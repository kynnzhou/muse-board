type Selection = { preferred: string; pinned: string; filters: string; changed: boolean };

export function selectTask(id: string, filters: string): Selection {
  return { preferred: id, pinned: id, filters, changed: false };
}

// A filter edit may pick a fallback, but subsequent polls must pin that exact row.
export function reconcileSelection(selection: Selection, filters: string, visible: { id: string }[]) {
  if (selection.changed) return selection;
  if (selection.filters !== filters || (!selection.pinned && visible.length)) {
    const pinned = visible.find(t => t.id === selection.preferred)?.id ?? visible[0]?.id ?? "";
    return { ...selection, filters, pinned };
  }
  if (selection.pinned && !visible.some(t => t.id === selection.pinned)) {
    return { ...selection, changed: true };
  }
  return selection;
}
