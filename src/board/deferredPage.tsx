import { useEffect, useState, type ComponentType } from "react";
import { text } from "./productionLanguage";
import { Button } from "./Button";

// Cache modules, not mounted pages. Studio's existing owner controls its lifetime.
export function deferredPage<P extends object>(load: () => Promise<ComponentType<P>>) {
  let cached: ComponentType<P> | undefined;
  let pending: Promise<ComponentType<P>> | undefined;
  return function DeferredPage(props: P) {
    const [View, setView] = useState(() => cached);
    const [failed, setFailed] = useState(false);
    const [attempt, setAttempt] = useState(0);
    useEffect(() => {
      if (View) return;
      let disposed = false;
      const request = pending ?? (pending = load().then(view => {
        cached = view;
        return view;
      }).catch(error => {
        pending = undefined;
        throw error;
      }));
      void request.then(view => {
        if (!disposed) setView(() => view);
      }, () => {
        if (!disposed) setFailed(true);
      });
      return () => { disposed = true; };
    }, [View, attempt]);
    if (View) return <View {...props} />;
    return <section className="mb-page-loading" role={failed ? "alert" : "status"}>
      <p>{failed
        ? text("页面加载失败，请重试。", "Could not load this page. Please try again.")
        : text("正在加载…", "Loading…")}</p>
      {failed && <Button onClick={() => { setFailed(false); setAttempt(value => value + 1); }}>
        {text("重试", "Retry")}
      </Button>}
    </section>;
  };
}
