"""Descriptor-relative metadata access. No descriptor numbers cross process boundaries."""

import contextlib
import errno
import fcntl
import re
import hashlib
import json
import os
import stat
import sys


class FileAccessError(Exception):
    """Only closed error codes are emitted by the command boundary."""


def os_failure(error):
    """Only a path that names no regular file is an unavailable file. The rest is an outage."""
    absent = error.errno in (errno.ENOENT, errno.ENOTDIR, errno.ELOOP, errno.ENXIO)
    return "file_unavailable" if absent else "helper_unavailable"


def segments(key):
    if not isinstance(key, str) or not key or len(key.encode()) > 4096:
        raise FileAccessError("file_unavailable")
    parts = key.split("/")
    if any(not part or part in (".", "..") or len(part.encode()) > 255 for part in parts):
        raise FileAccessError("file_unavailable")
    if any(ord(char) < 32 or ord(char) == 127 or char in "\\:" for char in key):
        raise FileAccessError("file_unavailable")
    return parts


def fingerprint(value):
    return (value.st_dev, value.st_ino, value.st_size, value.st_mtime_ns,
            value.st_ctime_ns, value.st_mode, value.st_nlink, value.st_uid, value.st_gid)


@contextlib.contextmanager
def open_parent(root, key, expected_root):
    if not os.path.isabs(root) or root == "/" or os.path.realpath(root) != root:
        raise FileAccessError("helper_unavailable")
    parts = segments(key)
    opened = []
    chain = []
    try:
        # A root that is gone or replaced says nothing about the files that it had.
        try:
            root_fd = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        except OSError as error:
            raise FileAccessError("helper_unavailable") from error
        opened.append(root_fd)
        root_stat = os.fstat(root_fd)
        if (str(root_stat.st_dev), str(root_stat.st_ino)) != (expected_root["device"], expected_root["inode"]):
            raise FileAccessError("helper_unavailable")
        parent = root_fd
        for part in parts[:-1]:
            child = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
            opened.append(child)
            chain.append((parent, part, child))
            parent = child
        def verify_location():
            try:
                current_root = os.stat(root, follow_symlinks=False)
            except OSError as error:
                raise FileAccessError("helper_unavailable") from error
            if (current_root.st_dev, current_root.st_ino) != (root_stat.st_dev, root_stat.st_ino):
                raise FileAccessError("helper_unavailable")
            for directory, name, descriptor in chain:
                linked = os.stat(name, dir_fd=directory, follow_symlinks=False)
                actual = os.fstat(descriptor)
                if (linked.st_dev, linked.st_ino) != (actual.st_dev, actual.st_ino) or stat.S_ISLNK(linked.st_mode):
                    raise FileAccessError("file_unavailable")

        verify_location()
        yield parent, parts[-1], verify_location
    finally:
        for descriptor in reversed(opened):
            os.close(descriptor)


@contextlib.contextmanager
def open_media(root, key, expected_root, writable=False):
    with open_parent(root, key, expected_root) as (parent, name, verify_parent):
        mode = os.O_RDWR if writable else os.O_RDONLY
        fd = os.open(name, mode | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
        try:
            def verify_location():
                verify_parent()
                entry = os.stat(name, dir_fd=parent, follow_symlinks=False)
                if not stat.S_ISREG(entry.st_mode) or not os.path.samestat(entry, os.fstat(fd)):
                    raise FileAccessError("file_unavailable")
            verify_location()
            yield fd, parent, name, verify_location
        finally:
            os.close(fd)


def digest_fd(fd, max_bytes):
    before = os.fstat(fd)
    if before.st_size > max_bytes:
        raise FileAccessError("file_too_large")
    os.lseek(fd, 0, os.SEEK_SET)
    digest = hashlib.sha256()
    size = 0
    while True:
        chunk = os.read(fd, 1024 * 1024)
        if not chunk:
            break
        size += len(chunk)
        if size > max_bytes:
            raise FileAccessError("file_too_large")
        digest.update(chunk)
    after = os.fstat(fd)
    if fingerprint(before) != fingerprint(after) or size != after.st_size:
        raise FileAccessError("read_unstable")
    return digest.hexdigest(), after


def inspect(request):
    for attempt in range(2):
        try:
            with open_media(request["root"], request["key"], request["rootIdentity"]) as (fd, parent, name, verify):
                digest, info = digest_fd(fd, request["maxFileBytes"])
                verify()
                return {"schemaVersion": 1, "digest": digest, "size": info.st_size,
                        "device": str(info.st_dev), "inode": str(info.st_ino),
                        "mtimeNs": str(info.st_mtime_ns), "ctimeNs": str(info.st_ctime_ns),
                        "mode": stat.S_IMODE(info.st_mode), "uid": info.st_uid, "gid": info.st_gid,
                        "nlink": info.st_nlink,
                        "writable": info.st_nlink == 1 and bool(info.st_mode & 0o222)}
        except FileAccessError as error:
            if str(error) != "read_unstable" or attempt == 1:
                raise


def delete_file(request):
    job = request["job"]
    expected = tuple(int(v) for v in request["identity"])
    if (not re.fullmatch(r"[a-f0-9-]{36}", job) or len(expected) != 9
            or expected[6] != 1 or not stat.S_ISREG(expected[5])):
        raise FileAccessError("revision_conflict")
    reservation = ".musiclatte-deletion-" + job
    operation = request["operation"]

    def matches_capture(info):
        observed = fingerprint(info)
        # Moving the confirmed inode changes its ctime.
        return observed[:4] + observed[5:] == expected[:4] + expected[5:]

    with open_parent(request["root"], request["key"], request["rootIdentity"]) as (parent, name, verify):
        if name == reservation:
            raise FileAccessError("revision_conflict")
        try:
            entry = os.stat(reservation, dir_fd=parent, follow_symlinks=False)
        except FileNotFoundError:
            if operation != "capture":
                return False
            os.mkdir(reservation, 0o700, dir_fd=parent)
            os.fsync(parent)
            entry = os.stat(reservation, dir_fd=parent, follow_symlinks=False)

        # Workers predating the private directory placed the captured file at this name.
        if stat.S_ISREG(entry.st_mode):
            if not matches_capture(entry):
                raise FileAccessError("revision_conflict")
            if operation == "discard":
                os.unlink(reservation, dir_fd=parent)
                os.fsync(parent)
            return True
        if (not stat.S_ISDIR(entry.st_mode) or entry.st_uid != os.geteuid()
                or stat.S_IMODE(entry.st_mode) != 0o700):
            raise FileAccessError("revision_conflict")

        slot = os.open(reservation, os.O_DIRECTORY | os.O_NOFOLLOW | os.O_RDONLY, dir_fd=parent)
        try:
            fcntl.flock(slot, fcntl.LOCK_EX)
            verify()
            if (not os.path.samestat(entry, os.fstat(slot)) or
                    not os.path.samestat(entry, os.stat(reservation, dir_fd=parent, follow_symlinks=False))):
                raise FileAccessError("revision_conflict")
            contents = os.listdir(slot)
            if contents:
                if contents != ["media"] or not matches_capture(os.stat("media", dir_fd=slot, follow_symlinks=False)):
                    raise FileAccessError("revision_conflict")
                if operation == "discard":
                    os.unlink("media", dir_fd=slot)
            elif operation == "capture":
                try:
                    with open_media(request["root"], request["key"], request["rootIdentity"]) as (fd, src, _, verify_source):
                        verify_source()
                        if not os.path.samestat(os.fstat(src), os.fstat(parent)) or fingerprint(os.fstat(fd)) != expected:
                            raise FileAccessError("revision_conflict")
                        # The locked, owner-only directory reserves the destination. Ordinary
                        # rename remains atomic on Unraid shares which reject RENAME_NOREPLACE.
                        os.rename(name, "media", src_dir_fd=parent, dst_dir_fd=slot)
                        if not matches_capture(os.stat("media", dir_fd=slot, follow_symlinks=False)):
                            # Restore a raced source only while its original name is free.
                            # If occupied, retain both entries and report the conflict.
                            try:
                                os.link("media", name, src_dir_fd=slot, dst_dir_fd=parent, follow_symlinks=False)
                            except OSError:
                                pass
                            else:
                                os.fsync(parent)
                                os.unlink("media", dir_fd=slot)
                            os.fsync(slot)
                            os.fsync(parent)
                            raise FileAccessError("revision_conflict")
                except FileNotFoundError as error:
                    raise FileAccessError("revision_conflict") from error
            os.fsync(slot)
            if operation == "discard":
                os.rmdir(reservation, dir_fd=parent)
            os.fsync(parent)
            return bool(contents) or operation == "capture"
        except FileAccessError:
            if (not os.listdir(slot) and
                    os.path.samestat(os.fstat(slot), os.stat(reservation, dir_fd=parent, follow_symlinks=False))):
                os.rmdir(reservation, dir_fd=parent)
                os.fsync(parent)
            raise
        finally:
            os.close(slot)


def main():
    try:
        if sys.version_info < (3, 10):
            raise FileAccessError("helper_unavailable")
        payload = sys.stdin.buffer.read(16385)
        if len(payload) > 16384:
            raise FileAccessError("helper_unavailable")
        request = json.loads(payload)
        if set(request) == {"root", "key", "rootIdentity", "operation"} and request["operation"] == "identity":
            with open_media(request["root"], request["key"], request["rootIdentity"]) as (fd, _, _, verify):
                identity = fingerprint(os.fstat(fd))
                verify()
                result = {"schemaVersion": 1, "identity": [str(field) for field in identity]}
        elif set(request) == {"root", "key", "rootIdentity", "operation", "identity", "job"} and request["operation"] in ("capture", "discard", "captured"):
            captured = delete_file(request)
            result = {"schemaVersion": 1, "captured": bool(captured)}
        elif set(request) == {"root", "key", "rootIdentity", "maxFileBytes"}:
            result = inspect(request)
        else:
            raise FileAccessError("helper_unavailable")
    except FileAccessError as error:
        result = {"error": str(error)}
    except OSError as error:
        result = {"error": os_failure(error)}
    except Exception:
        result = {"error": "helper_unavailable"}
    sys.stdout.write(json.dumps(result, separators=(",", ":")))


if __name__ == "__main__":
    main()
