import { invoke } from "@tauri-apps/api/core";
import { useState,useEffect } from "react";
import { Button } from "./Button";
type Row={id:string;status:string;accountId?:string;groupId?:string;prompt:string;result?:{content?:string;error?:string}};
export function Receipts(){
 const [rows,setRows]=useState<Row[]>([]),[error,setError]=useState("");
 const read=()=>invoke<Row[]>("board_workspace",{action:"task_list",args:{}}).then(setRows).catch(e=>setError(String(e)));
 useEffect(()=>{void read()},[]);
 return <main className="mb-main" style={{overflow:"auto",padding:"var(--pad)",userSelect:"text"}}>
 <div className="mb-heading"><h2>任务记录</h2><Button onClick={read}>刷新</Button></div>
 {error || (!rows.length && "暂无任务记录")}
 {rows.map(r=><details key={r.id}><summary>{r.status==="needs_review"?"待核对 · 请勿重复发送":r.status} · {r.accountId||r.groupId} · {r.prompt.slice(0,48)}</summary><p>{r.id}</p><p>{r.prompt}</p><p>{r.result?.content || r.result?.error}</p></details>)}
 </main>
}
