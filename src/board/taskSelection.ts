type Selection = { preferred: string; pinned: string; filters: string; changed: boolean; approvalId?: string };
type Row = { id: string; status?: string; approval?: { approvalId: string } };

export function selectTask(id: string, filters: string): Selection {
  return { preferred: id, pinned: id, filters, changed: false };
}

// A filter edit may pick a fallback. Polls must preserve both the row and its request.
export function reconcileSelection(selection: Selection, filters: string, visible: Row[]): Selection {
  if (selection.changed) return selection;
  const choosing = selection.filters !== filters || (!selection.pinned && visible.length > 0);
  const row = choosing
    ? visible.find(t => t.id === selection.preferred) ?? visible[0]
    : visible.find(t => t.id === selection.pinned);
  const approvalId = row?.status === "waiting_approval" ? row.approval?.approvalId : undefined;
  if (selection.approvalId && row?.id === selection.pinned && selection.approvalId !== approvalId) {
    return { ...selection, changed: true };
  }
  if (choosing) return { ...selection, filters, pinned: row?.id ?? "", approvalId };
  if (selection.pinned && !row) {
    return { ...selection, changed: true };
  }
  return approvalId === selection.approvalId ? selection : { ...selection, approvalId };
}
