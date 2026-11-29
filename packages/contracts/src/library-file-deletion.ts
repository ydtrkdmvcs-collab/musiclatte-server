export const activeLibraryFileDeletionStates = [
  'queued',
  'capturing',
  'moving',
  'captured',
  'scanning',
] as const;
export type ActiveLibraryFileDeletionState = (typeof activeLibraryFileDeletionStates)[number];
export type LibraryFileDeletionOutcome = 'pending' | 'conflict' | 'complete';
export interface LibraryFileDeletion {
  id: string;
  state: ActiveLibraryFileDeletionState | 'complete' | 'conflict';
}
const states = new Set<string>([...activeLibraryFileDeletionStates, 'complete', 'conflict']);
export function isLibraryFileDeletion(value: unknown): value is LibraryFileDeletion {
  return (
    !!value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    'id' in value &&
    typeof value.id === 'string' &&
    value.id.length > 0 &&
    'state' in value &&
    typeof value.state === 'string' &&
    states.has(value.state)
  );
}
export function libraryFileDeletionOutcome({
  state,
}: LibraryFileDeletion): LibraryFileDeletionOutcome {
  return state === 'complete' || state === 'conflict' ? state : 'pending';
}
