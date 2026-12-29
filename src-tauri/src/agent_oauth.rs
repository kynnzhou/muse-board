//! OAuth for public MCP clients. Only the desktop can approve a request. Pairing and
//! authorization codes are separate, so approving a browser never grants it a bearer.
use super::{db, now, record, PREFIX, SCOPES};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use rand::{rngs::OsRng, Rng, RngCore};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{collections::HashMap, path::Path};
use url::Url;

type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;
const HOUR: i64 = 3600_000;
const APP_LIMIT: i64 = 50;
fn secret() -> String {
  let mut buf = [0; 32];
  OsRng.fill_bytes(&mut buf);
  URL_SAFE_NO_PAD.encode(buf)
}
fn hash(s: &str) -> Vec<u8> {
  Sha256::digest(s.as_bytes()).to_vec()
}
fn table(root: &Path) -> Result<Connection> {
  let conn = db(root)?;
  conn.execute_batch("CREATE TABLE IF NOT EXISTS registrations(id TEXT PRIMARY KEY, issuer TEXT, name TEXT, redirects TEXT, seen INTEGER);
 CREATE TABLE IF NOT EXISTS approvals(id TEXT PRIMARY KEY, app TEXT, redirect TEXT, state TEXT, scope TEXT, challenge TEXT, expires INTEGER, pin BLOB, tries INTEGER DEFAULT 0, code BLOB UNIQUE);")?;
  Ok(conn)
}
fn valid_redirect(raw: &str) -> bool {
  let Ok(url) = Url::parse(raw) else {
    return false;
  };
  raw.len() <= 2048
    && raw.is_ascii()
    && !raw.contains(char::is_whitespace)
    && !raw.contains(char::is_control)
    && !raw.contains('\\')
    && url.fragment().is_none()
    && url.username().is_empty()
    && url.password().is_none()
    && url.host().is_some()
    && (url.scheme() == "https"
      || (url.scheme() == "http"
        && matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"))))
    && !url
      .query_pairs()
      .any(|(key, _)| matches!(key.as_ref(), "code" | "state" | "error"))
}
fn register(conn: &Connection, issuer: &str, body: &[u8]) -> Result<Value> {
  let data: Value = serde_json::from_slice(body)?;
  let name = data["client_name"].as_str().unwrap_or("MCP client").trim();
  let urls = data["redirect_uris"].as_array().ok_or("redirect_uris")?;
  if name.is_empty()
    || name.chars().count() > 60
    || name.contains(char::is_control)
    || name.contains(PREFIX)
    || urls.is_empty()
    || urls.len() > 10
    || !urls.iter().all(|s| s.as_str().is_some_and(valid_redirect))
    || data["token_endpoint_auth_method"]
      .as_str()
      .is_some_and(|method| method != "none")
  {
    return Err("invalid_client_metadata".into());
  }
  let id = secret();
  conn.execute("DELETE FROM registrations WHERE seen<?1 AND id NOT IN (SELECT app FROM approvals WHERE expires>?2) AND id NOT IN (SELECT app FROM grants WHERE deadline>?2 AND refresh IS NOT NULL)",params![now()-600_000,now()])?;
  if conn.execute(
    "INSERT INTO registrations SELECT ?1,?2,?3,?4,?5 WHERE (SELECT count(*) FROM registrations)<?6",
    params![
      id,
      issuer,
      name,
      data["redirect_uris"].to_string(),
      now(),
      APP_LIMIT
    ],
  )? != 1
  {
    return Err("limit".into());
  }
  Ok(
    json!({"client_id":id,"client_name":name,"redirect_uris":urls,"grant_types":["authorization_code","refresh_token"],"response_types":["code"],"token_endpoint_auth_method":"none"}),
  )
}
type Form = HashMap<String, String>;
fn parse(input: &[u8]) -> Result<Form> {
  let mut fields = Form::new();
  for (key, value) in url::form_urlencoded::parse(input) {
    if value.len() > 4096
      || fields
        .insert(key.into_owned(), value.into_owned())
        .is_some()
    {
      return Err("invalid_request".into());
    }
  }
  Ok(fields)
}
fn get<'a>(args: &'a Form, key: &str) -> &'a str {
  args.get(key).map(String::as_str).unwrap_or("")
}
fn resource_matches(f: &Form, origin: &str) -> bool {
  !f.contains_key("resource") || get(f, "resource") == format!("{origin}/mcp")
}
fn start(conn: &Connection, origin: &str, f: &Form) -> Result<String> {
  let app = get(f, "client_id");
  let redirect = get(f, "redirect_uri");
  let challenge = get(f, "code_challenge");
  let redirects: String = conn.query_row(
    "SELECT redirects FROM registrations WHERE id=?1 AND issuer=?2",
    params![app, origin],
    |r| r.get(0),
  )?;
  let urls: Vec<String> = serde_json::from_str(&redirects)?;
  if !urls.iter().any(|s| s == redirect)
    || get(f, "response_type") != "code"
    || get(f, "code_challenge_method") != "S256"
    || URL_SAFE_NO_PAD.decode(challenge)?.len() != 32
    || !resource_matches(f, origin)
  {
    return Err("invalid_request".into());
  }
  let mut scope = "read";
  for item in get(f, "scope").split_ascii_whitespace() {
    if !SCOPES.contains(&item) {
      return Err("invalid_scope".into());
    }
    if super::allows(item, scope) {
      scope = item;
    }
  }
  let id = secret();
  conn.execute("DELETE FROM approvals WHERE expires<=?1", [now()])?;
  if conn.execute("INSERT INTO approvals(id,app,redirect,state,scope,challenge,expires) SELECT ?1,?2,?3,?4,?5,?6,?7 WHERE (SELECT count(*) FROM approvals)<50",params![id,app,redirect,get(f,"state"),scope,challenge,now()+600_000])?!=1{return Err("limit".into())}
  Ok(id)
}

pub(super) fn desktop(root: &Path, action: &str, args: &Value) -> Result<Value> {
  let conn = table(root)?;
  if action == "access_pending" {
    let mut stmt=conn.prepare("SELECT p.id,r.name,p.scope,p.redirect,r.issuer,p.expires,p.pin IS NOT NULL FROM approvals p JOIN registrations r ON p.app=r.id WHERE p.expires>?1 AND p.code IS NULL ORDER BY p.rowid DESC")?;
    let rows=stmt.query_map([now()],|r|Ok(json!({"id":r.get::<_,String>(0)?,"name":r.get::<_,String>(1)?,"scope":r.get::<_,String>(2)?,"redirect":r.get::<_,String>(3)?,"issuer":r.get::<_,String>(4)?,"expiresAt":r.get::<_,i64>(5)?,"approved":r.get::<_,bool>(6)?})))?.collect::<rusqlite::Result<Vec<_>>>()?;
    return Ok(Value::Array(rows));
  }
  let id = args["id"].as_str().ok_or("缺少申请编号")?;
  if args["allow"] == false {
    conn.execute("DELETE FROM approvals WHERE id=?1 AND code IS NULL", [id])?;
    return Ok(json!({}));
  }
  let pin = format!("{:06}", OsRng.gen_range(0..1_000_000u32));
  if args["allow"] != true
    || conn.execute(
      "UPDATE approvals SET pin=?2 WHERE id=?1 AND expires>?3 AND code IS NULL AND tries<5",
      params![id, hash(&pin), now()],
    )? != 1
  {
    return Err("授权申请已过期".into());
  }
  Ok(json!({"pin":pin}))
}
fn pair(conn: &mut Connection, origin: &str, f: &Form) -> Result<String> {
  let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
  let id = get(f, "request");
  let (redirect,state,pin):(String,String,Vec<u8>)=tx.query_row("SELECT redirect,state,pin FROM approvals p JOIN registrations r ON r.id=p.app WHERE p.id=?1 AND issuer=?2 AND code IS NULL AND pin IS NOT NULL AND expires>?3 AND tries<5",params![id,origin,now()],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?)))?;
  if hash(get(f, "pin")) != pin {
    tx.execute("UPDATE approvals SET tries=tries+1,expires=CASE WHEN tries>=4 THEN 0 ELSE expires END WHERE id=?1",[id])?;
    tx.commit()?;
    return Err("invalid_pin".into());
  }
  let code = secret();
  tx.execute(
    "UPDATE approvals SET code=?2,expires=?3,pin=NULL WHERE id=?1",
    params![id, hash(&code), now() + 300_000],
  )?;
  let mut target = Url::parse(&redirect)?;
  target.query_pairs_mut().append_pair("code", &code);
  if !state.is_empty() {
    target.query_pairs_mut().append_pair("state", &state);
  }
  tx.commit()?;
  Ok(target.to_string())
}
fn exchange(conn: &mut Connection, issuer: &str, f: &Form) -> Result<Value> {
  let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
  let app = get(f, "client_id");
  let at = now();
  let bearer = format!("{PREFIX}{}", secret());
  let refresh = secret();
  if !resource_matches(f, issuer) {
    return Err("invalid_target".into());
  }
  let (id, scope): (String, String) = match get(f, "grant_type") {
    "authorization_code" => {
      let verifier = get(f, "code_verifier");
      if !(43..=128).contains(&verifier.len())
        || !verifier
          .bytes()
          .all(|b| b.is_ascii_alphanumeric() || b"-._~".contains(&b))
      {
        return Err("invalid_grant".into());
      }
      let code = hash(get(f, "code"));
      let (name,scope):(String,String)=tx.query_row("SELECT name,scope FROM approvals p JOIN registrations r ON r.id=p.app WHERE code=?1 AND redirect=?2 AND app=?3 AND challenge=?4 AND issuer=?5 AND expires>?6",params![code,get(f,"redirect_uri"),app,URL_SAFE_NO_PAD.encode(hash(verifier)),issuer,at],|r|Ok((r.get(0)?,r.get(1)?)))?;
      tx.execute("DELETE FROM approvals WHERE code=?1", [code])?;
      let id = format!("agent_{}", uuid::Uuid::new_v4().simple());
      tx.execute(
        "INSERT INTO clients(id,name,scope,digest,created) VALUES(?1,?2,?3,?4,?5)",
        params![id, name, scope, hash(&bearer), at],
      )?;
      tx.execute(
        "INSERT INTO grants VALUES(?1,?2,?3,?4,?5,?6)",
        params![id, app, issuer, at + HOUR, hash(&refresh), at + 720 * HOUR],
      )?;
      record(&tx, &id, "oauth_connect", true, at)?;
      (id, scope)
    }
    "refresh_token" => {
      let (id,scope):(String,String)=tx.query_row("SELECT c.id,c.scope FROM grants g JOIN clients c ON c.id=g.client WHERE app=?1 AND issuer=?2 AND refresh=?3 AND deadline>?4 AND revoked IS NULL",params![app,issuer,hash(get(f,"refresh_token")),at],|r|Ok((r.get(0)?,r.get(1)?)))?;
      if f.contains_key("scope") && get(f, "scope") != scope {
        return Err("invalid_scope".into());
      }
      tx.execute(
        "UPDATE grants SET expires=?2,refresh=?3,deadline=?4 WHERE client=?1",
        params![id, at + HOUR, hash(&refresh), at + 720 * HOUR],
      )?;
      tx.execute(
        "UPDATE clients SET digest=?2 WHERE id=?1",
        params![id, hash(&bearer)],
      )?;
      record(&tx, &id, "oauth_refresh", true, at)?;
      (id, scope)
    }
    _ => return Err("unsupported_grant_type".into()),
  };
  tx.execute(
    "UPDATE registrations SET seen=?2 WHERE id=?1",
    params![app, at],
  )?;
  tx.commit()?;
  Ok(
    json!({"access_token":bearer,"token_type":"Bearer","refresh_token":refresh,"expires_in":3600,"scope":scope,"connection_id":id}),
  )
}
fn revoke(conn: &mut Connection, issuer: &str, f: &Form) -> Result<()> {
  let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
  let id:Option<String>=tx.query_row("SELECT client FROM grants JOIN clients ON id=client WHERE issuer=?1 AND (refresh=?2 OR digest=?2) AND revoked IS NULL",params![issuer,hash(get(f,"token"))],|r|r.get(0)).optional()?;
  if let Some(id) = id {
    tx.execute(
      "UPDATE clients SET digest=NULL,revoked=?2 WHERE id=?1",
      params![id, now()],
    )?;
    tx.execute("UPDATE grants SET refresh=NULL WHERE client=?1", [&id])?;
    record(&tx, &id, "oauth_revoke", true, now())?;
  }
  tx.commit()?;
  Ok(())
}
fn response(status: &str, kind: &str, headers: &str, body: &str) -> String {
  format!("HTTP/1.1 {status}\r\nContent-Type: {kind}; charset=utf-8\r\nCache-Control: no-store\r\nReferrer-Policy: no-referrer\r\nContent-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'\r\nX-Content-Type-Options: nosniff\r\n{headers}Content-Length: {}\r\nConnection: close\r\n\r\n{body}",body.len())
}
fn json_reply(status: &str, body: Value) -> String {
  response(status, "application/json", "", &body.to_string())
}
pub fn challenge(origin: &str) -> String {
  response("401 Unauthorized","application/json",&format!("WWW-Authenticate: Bearer resource_metadata=\"{origin}/.well-known/oauth-protected-resource/mcp\"\r\n"),r#"{"error":"unauthorized or rate limited"}"#)
}
fn page(id: &str) -> String {
  // Only server-generated base64url IDs are interpolated into this page.
  let short = &id[..8];
  let html = format!(
    r#"<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Muse Board · OAuth</title>
<style>
body{{color-scheme:light dark;margin:0;background:Canvas;color:CanvasText;font:1rem/1.6 system-ui,sans-serif}}
main{{max-width:28rem;margin:5vh auto;padding:1.25rem}}
h1{{font-size:1.4rem}}h2{{font:600 1.6rem monospace;letter-spacing:.08em}}
input,button{{box-sizing:border-box;display:block;width:100%;font:inherit;padding:.6rem;border:1px solid #888;border-radius:.5rem;margin:.5rem 0 1rem}}
input{{letter-spacing:.2em}}button{{background:#1957bb;color:white;cursor:pointer;border:0}}
</style><main><h1>Muse Board</h1><h2>{short}</h2><p>打开 Muse Board → 外部接入，核对上方编号、回调地址和权限后批准。请在此输入桌面端显示的 6 位配对码。</p><p lang="en">Open External access in Muse Board. Check the request ID, callback and permissions before approving. Enter the six-digit code here.</p><form method="post" action="/oauth/authorize"><input type="hidden" name="request" value="{id}"><label>配对码 / Pairing code <input name="pin" inputmode="numeric" pattern="[0-9]{{6}}" maxlength="6" required autocomplete="off"></label> <button>连接 / Connect</button></form></main></html>"#
  );
  response("200 OK", "text/html", "", &html)
}
pub fn http(
  root: &Path,
  origin: &str,
  method: &str,
  target: &str,
  mime: &str,
  body: &[u8],
) -> String {
  let (path, query) = target.split_once('?').unwrap_or((target, ""));
  match (method, path) {
    (
      "GET",
      "/.well-known/oauth-protected-resource" | "/.well-known/oauth-protected-resource/mcp",
    ) => {
      return json_reply(
        "200 OK",
        json!({"resource":format!("{origin}/mcp"),"authorization_servers":[origin],"scopes_supported":SCOPES,"bearer_methods_supported":["header"]}),
      )
    }
    ("GET", "/.well-known/oauth-authorization-server") => {
      return json_reply(
        "200 OK",
        json!({"issuer":origin,"registration_endpoint":format!("{origin}/oauth/register"),"authorization_endpoint":format!("{origin}/oauth/authorize"),"token_endpoint":format!("{origin}/oauth/token"),"revocation_endpoint":format!("{origin}/oauth/revoke"),"response_types_supported":["code"],"grant_types_supported":["authorization_code","refresh_token"],"code_challenge_methods_supported":["S256"],"token_endpoint_auth_methods_supported":["none"],"scopes_supported":SCOPES}),
      )
    }
    _ => {}
  }
  let result = (|| -> Result<String> {
    if body.len() > 32768 || query.len() > 16384 {
      return Err("invalid_request".into());
    }
    let mut conn = table(root)?;
    if method == "POST" {
      let expected = if path == "/oauth/register" {
        "application/json"
      } else {
        "application/x-www-form-urlencoded"
      };
      if mime.split(';').next() != Some(expected) {
        return Err("content_type".into());
      }
    }
    Ok(match (method, path) {
      ("POST", "/oauth/register") => json_reply("201 Created", register(&conn, origin, body)?),
      ("GET", "/oauth/authorize") => page(&start(&conn, origin, &parse(query.as_bytes())?)?),
      ("POST", "/oauth/authorize") => response(
        "303 See Other",
        "text/plain",
        &format!("Location: {}\r\n", pair(&mut conn, origin, &parse(body)?)?),
        "",
      ),
      ("POST", "/oauth/token") => json_reply("200 OK", exchange(&mut conn, origin, &parse(body)?)?),
      ("POST", "/oauth/revoke") => {
        revoke(&mut conn, origin, &parse(body)?)?;
        json_reply("200 OK", json!({}))
      }
      _ => json_reply("404 Not Found", json!({"error":"not_found"})),
    })
  })();
  result.unwrap_or_else(|_| if path=="/oauth/authorize" && method=="POST" {response("400 Bad Request","text/plain","","配对码无效或请求已失效。返回后重试或重新连接。 Invalid code or expired request. Go back to retry or reconnect.")} else {json_reply("400 Bad Request",json!({"error":if path=="/oauth/token"{"invalid_grant"}else{"invalid_request"}}))})
}

#[cfg(test)]
pub(crate) async fn test_flow(root: &Path, base: &str) {
  let client = reqwest::Client::builder()
    .no_proxy()
    .redirect(reqwest::redirect::Policy::none())
    .build()
    .unwrap();
  let mcp = format!("{base}/mcp");
  let first = client.post(&mcp).send().await.unwrap();
  assert_eq!(first.status(), 401);
  assert!(first.headers()["www-authenticate"]
    .to_str()
    .unwrap()
    .contains("oauth-protected-resource/mcp"));
  let meta: Value = client
    .get(format!("{base}/.well-known/oauth-authorization-server"))
    .send()
    .await
    .unwrap()
    .json()
    .await
    .unwrap();
  assert_eq!(meta["issuer"], base);
  let callback = "http://127.0.0.1:54321/callback";
  let app: Value = client
    .post(meta["registration_endpoint"].as_str().unwrap())
    .json(&json!({"client_name":"My test app","redirect_uris":[callback]}))
    .send()
    .await
    .unwrap()
    .json()
    .await
    .unwrap();
  let id = app["client_id"].as_str().unwrap();
  let verifier = secret();
  let challenge = URL_SAFE_NO_PAD.encode(hash(&verifier));
  let auth = client
    .get(meta["authorization_endpoint"].as_str().unwrap())
    .query(&[
      ("client_id", id),
      ("response_type", "code"),
      ("redirect_uri", callback),
      ("code_challenge_method", "S256"),
      ("code_challenge", &challenge),
      ("scope", "read"),
      ("state", "request 1"),
      ("resource", &mcp),
    ])
    .send()
    .await
    .unwrap();
  let page = auth.text().await.unwrap();
  let pending = desktop(root, "access_pending", &json!({})).unwrap();
  let request = pending[0]["id"].as_str().unwrap();
  assert!(page.contains(request));
  let post = |path: &str, fields: &[(&str, &str)]| {
    client
      .post(format!("{base}/oauth/{path}"))
      .header("Content-type", "application/x-www-form-urlencoded")
      .body(
        url::form_urlencoded::Serializer::new(String::new())
          .extend_pairs(fields.iter().copied())
          .finish(),
      )
  };
  let approve = |code: &str| post("authorize", &[("request", request), ("pin", code)]);
  assert_eq!(approve("no").send().await.unwrap().status(), 400);
  let approved = desktop(root, "access_decide", &json!({"id":request,"allow":true})).unwrap();
  let pin = approved["pin"].as_str().unwrap();
  assert_eq!(approve("incorrect").send().await.unwrap().status(), 400);
  let redir = approve(pin).send().await.unwrap();
  assert_eq!(redir.status(), 303);
  assert_eq!(approve(pin).send().await.unwrap().status(), 400);
  let dest = Url::parse(redir.headers()["location"].to_str().unwrap()).unwrap();
  let fields = parse(dest.query().unwrap().as_bytes()).unwrap();
  assert_eq!(fields["state"], "request 1");
  let token = |v: &str| {
    post(
      "token",
      &[
        ("grant_type", "authorization_code"),
        ("code", &fields["code"]),
        ("code_verifier", v),
        ("client_id", id),
        ("redirect_uri", callback),
      ],
    )
  };
  assert_eq!(token(&secret()).send().await.unwrap().status(), 400);
  let grant: Value = token(&verifier).send().await.unwrap().json().await.unwrap();
  assert_eq!(token(&verifier).send().await.unwrap().status(), 400);
  let access = grant["access_token"].as_str().unwrap();
  let read = |key: &str| {
    client
      .post(&mcp)
      .bearer_auth(key)
      .json(&json!({"method":"tools/list","id":10,"jsonrpc":"2.0"}))
  };
  assert_eq!(read(access).send().await.unwrap().status(), 200);
  assert!(super::authenticate_at(root, access, "https://elsewhere.invalid").is_none());
  assert!(super::admit_at(root, access, now() + HOUR, base)
    .unwrap()
    .is_none());
  let refresh = || {
    post(
      "token",
      &[
        ("grant_type", "refresh_token"),
        ("refresh_token", grant["refresh_token"].as_str().unwrap()),
        ("client_id", id),
      ],
    )
  };
  let second: Value = refresh().send().await.unwrap().json().await.unwrap();
  assert_eq!(grant["connection_id"], second["connection_id"]);
  assert_eq!(refresh().send().await.unwrap().status(), 400);
  assert_eq!(read(access).send().await.unwrap().status(), 401);
  let new_key = second["access_token"].as_str().unwrap();
  assert_eq!(read(new_key).send().await.unwrap().status(), 200);
  assert_eq!(
    post("revoke", &[("token", new_key)])
      .send()
      .await
      .unwrap()
      .status(),
    200
  );
  assert_eq!(read(new_key).send().await.unwrap().status(), 401);
  assert!(desktop(root, "access_pending", &json!({}))
    .unwrap()
    .as_array()
    .unwrap()
    .is_empty());
}

#[cfg(test)]
#[test]
fn pairing_rejects_bad_callbacks_unknown_scopes_and_stale_requests() {
  let dir = tempfile::tempdir().unwrap();
  let root = dir.path();
  let origin = "https://board.example";
  let mut db = table(root).unwrap();
  for url in [
    "http://example.org/",
    "https://name@example.org/",
    "https://example.org/#token",
    "file:///C:/hello",
  ] {
    assert!(!valid_redirect(url));
  }
  let app = register(
    &db,
    origin,
    br#"{"redirect_uris":["https://client.example/callback"]}"#,
  )
  .unwrap();
  let mut form=parse(format!("response_type=code&client_id={}&redirect_uri=https://client.example/callback&code_challenge_method=S256&code_challenge={}",app["client_id"].as_str().unwrap(),secret()).as_bytes()).unwrap();
  for (k, v) in [
    ("scope", "admin"),
    ("redirect_uri", "https://client.example/other"),
    ("code_challenge_method", "plain"),
    ("resource", "https://other.example/mcp"),
  ] {
    let mut bad = form.clone();
    bad.insert(k.into(), v.into());
    assert!(start(&db, origin, &bad).is_err())
  }
  form.insert("scope".into(), "read generate".into());
  let id = start(&db, origin, &form).unwrap();
  let approval = desktop(root, "access_decide", &json!({"id":id,"allow":true})).unwrap();
  let mut args = parse(format!("request={id}&pin=invalid").as_bytes()).unwrap();
  for _ in 0..5 {
    assert!(pair(&mut db, origin, &args).is_err());
  }
  args.insert("pin".into(), approval["pin"].as_str().unwrap().to_owned());
  assert!(pair(&mut db, origin, &args).is_err());
  let id = start(&db, origin, &form).unwrap();
  desktop(root, "access_decide", &json!({"id":id,"allow":false})).unwrap();
  assert!(desktop(root, "access_decide", &json!({"id":id,"allow":true})).is_err());
}
