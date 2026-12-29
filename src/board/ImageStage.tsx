import { useLayoutEffect, useRef, useState } from "react";
import { Maximize2, Minus, Plus, X, ChevronLeft, ChevronRight } from "lucide-react";
import { AssetImage } from "./AssetImage";
import { arrive, motionMode } from "./lakeMotion";
import { text } from "./productionLanguage";

type Picture = { id: string; name: string };
type Props = { items: Picture[]; current: Picture; select(id:string): void; close?(): void };
const fit = { x:0, y:0, scale:1 };
export function ImageStage({ items, current, select, close }: Props) {
  const [view, setView] = useState(fit);
  const [expanded, expand] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const origin = useRef("");
  const closing = useRef(false);
  const drag = useRef<{x:number;y:number} | undefined>(undefined);
  useLayoutEffect(() => {
    const node = dialog.current;
    if (!node) return;
    const rect = document.activeElement?.getBoundingClientRect();
    origin.current = rect?.width ? "translate(" + (rect.left + rect.width/2 - innerWidth/2) + "px," + (rect.top + rect.height/2 - innerHeight/2) + "px) scale(.28)" : "scale(.9)";
    node.showModal();
    arrive(node, origin.current, 210);
    return () => node.close();
  }, []);
  useLayoutEffect(() => { setView(fit); drag.current = undefined; }, [current.id]);
  function dismiss() {
    const node = dialog.current;
    if (!node || !close || closing.current) return;
    if (motionMode() !== "full" || !node.animate) return close();
    closing.current = true;
    const animation = node.animate([{opacity:1},{opacity:0,transform:origin.current}], {duration:145,easing:"ease-in"});
    animation.onfinish = close;
    animation.oncancel = close;
  }
  function move(step: number) {
    const index = items.findIndex(a => a.id === current.id);
    if (items.length > 1) select(items[(index + step + items.length) % items.length].id);
  }
  function zoom(delta:number) {
    setView(v => {
      const scale = Math.max(1, Math.min(4, v.scale + delta));
      return scale === 1 ? fit : { x:v.x * (scale-1)/(v.scale-1 || 1), y:v.y * (scale-1)/(v.scale-1 || 1), scale };
    });
  }
  const stage = <div className="lake-viewer" onKeyDown={e => {
    if (e.key === "ArrowLeft" || e.key === "ArrowRight") { e.preventDefault(); move(e.key === "ArrowLeft" ? -1 : 1); }
    if (e.key === "+" || e.key === "-") zoom(e.key === "+" ? .25 : -.25);
    if (e.key === "0") setView(fit);
  }}>
    <div className="lake-viewport" tabIndex={0} aria-label={current.name} data-zoomed={view.scale>1}
      onDoubleClick={() => close ? setView(view.scale === 1 ? {...fit,scale:2} : fit) : expand(true)}
      onPointerDown={e => {
        if (view.scale <= 1 || e.button !== 0) return;
        drag.current = {x:e.clientX-view.x,y:e.clientY-view.y};
        e.currentTarget.setPointerCapture(e.pointerId);
      }} onLostPointerCapture={()=>{drag.current=undefined;}}
      onPointerMove={e => {
        if (!drag.current || !e.currentTarget.hasPointerCapture(e.pointerId)) return;
        const clamp = (n:number, size:number) => Math.sign(n) * Math.min(Math.abs(n),size*(view.scale-1)/2);
        setView({...view,x:clamp(e.clientX-drag.current.x,e.currentTarget.clientWidth),y:clamp(e.clientY-drag.current.y,e.currentTarget.clientHeight)});
      }} onDragStart={e=>e.preventDefault()}>
      <div style={{transform:'translate('+view.x+'px,'+view.y+'px) scale('+view.scale+')'}}>
        <AssetImage key={current.id} id={current.id} name={current.name} full/>
      </div>
    </div>
    <div className="lake-zoom">
      {items.length>1 && <button aria-label={text("上一张","Previous image")} onClick={()=>move(-1)}><ChevronLeft/></button>}
      <button aria-label={text("缩小","Zoom out")} disabled={view.scale===1} onClick={()=>zoom(-.25)}><Minus/></button>
      <button aria-label={text("适应画布","Fit to view")} onClick={()=>setView(fit)}>{Math.round(view.scale*100)}%</button>
      <button aria-label={text("放大","Zoom in")} disabled={view.scale===4} onClick={()=>zoom(.25)}><Plus/></button>
      {items.length>1 && <button aria-label={text("下一张","Next image")} onClick={()=>move(1)}><ChevronRight/></button>}
      {close ? <button aria-label={text("关闭预览","Close preview")} onClick={dismiss}><X/></button> : <button aria-label={text("沉浸预览","Expand image")} onClick={()=>expand(true)}><Maximize2/></button>}
    </div>
  </div>;
  if (close) return <dialog className="lake-lightbox" ref={dialog} aria-label={current.name}
    onCancel={e=>{e.preventDefault();dismiss();}} onClick={e=>{if (e.target===e.currentTarget) dismiss();}}>
    <strong>{current.name}</strong>{stage}
  </dialog>;
  return <>{stage}{expanded && <ImageStage items={items} current={current} select={select} close={()=>expand(false)}/>}</>;
}
