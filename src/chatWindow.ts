// Keep the live message window intact for streaming, approval and jump actions.
// Browse older messages in bounded pages, and bound even very broad searches.
const HISTORY_PAGE_SIZE = 40;
const SEARCH_PAGE_SIZE = 24;

export function chatWindow<T>(history: T[], recent: T[], searching: boolean, requestedPage: number) {
  const count = history.length + recent.length;
  const maxPage = searching
    ? Math.max(0, Math.ceil(count / SEARCH_PAGE_SIZE) - 1)
    : Math.ceil(history.length / HISTORY_PAGE_SIZE);
  const page = Math.min(Math.max(0, requestedPage), maxPage);
  if (!searching && page === 0) {
    return { page, maxPage, history: [], recent };
  }
  const size = searching ? SEARCH_PAGE_SIZE : HISTORY_PAGE_SIZE;
  const end = searching ? count - page * size : history.length - (page - 1) * size;
  const start = Math.max(0, end - size);
  return {
    page,
    maxPage,
    history: history.slice(Math.min(start, history.length), Math.min(end, history.length)),
    recent: recent.slice(Math.max(0, start - history.length), Math.max(0, end - history.length)),
  };
}
