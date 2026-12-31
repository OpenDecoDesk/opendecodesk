import { checkCurrentPassword } from "./adminAuth.js";
import { getUserById, getBusinessProfile } from "./db.js";
import { privateHost_ } from "./vendorImages.js";
import { readBodyWithLimit } from "./fileUpload.js";
const VERSION = 5, MIGRATION = 4, MINUTE = 60000;
const WINDOW = 10*MINUTE, CLOCK = 2*MINUTE, DURATION = 48*60*MINUTE;

const rsa = {name:"RSA-OAEP",hash:"SHA-256"};
const encode = s => new TextEncoder().encode(s);
const b64 = a => btoa(String.fromCharCode(...new Uint8Array(a)));
const raw = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
const digest = async b => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", b)), n=>n.toString(16).padStart(2,"0")).join("");
const tokenFor = data => b64(encode(JSON.stringify(data))).replace(/\+/g,"-").replace(/\//g,"_").replace(/=+$/,"");
const check = (ok,message) => { if (!ok) throw Object.assign(new Error(message),{exchange:true}); };
const expired = "This approval expired or was revoked. Start a new approval on the desktop.";
const update = "The website and desktop need matching exchange versions. Update both installations or use offline exchange.";
const unavailable = "Open the direct HTTPS web admin address. If a sign-in gateway blocks the desktop, use offline exchange.";
const uuid = s => typeof s==="string" && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(s);
const validTime = n => Number.isSafeInteger(n) && Math.abs(n-Date.now()) <= CLOCK;

function webOrigin(value) {
  let u;
  try { u = new URL(value); } catch { /* handled below */ }
  check(u && u.protocol==="https:" && u.pathname==="/" && !u.username && !u.password &&
    !u.search && !u.hash && !privateHost_(u.hostname) && u.hostname.includes("."), unavailable);
  return u.origin;
}
async function parseLink(token, origin, replacement=false) {
  let request;
  try {
    if (typeof token==="string" && /^[A-Za-z0-9_-]{1,2048}$/.test(token))
      request = JSON.parse(new TextDecoder().decode(raw(token.replace(/-/g,"+").replace(/_/g,"/"))));
  } catch { /* fail closed */ }
  check(request && tokenFor(request)===token && request.origin===origin && uuid(request.id) &&
    uuid(request.workspace) && typeof request.publicKey==="string" && request.publicKey.length<=512 &&
    typeof request.device==="string" && request.device.trim() && request.device.length<=64 &&
    !/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(request.device), "Open the original link from your desktop on this website.");
  check((request.replace===true)===replacement,"Open the correct approval link for this operation.");
  check(request.version===VERSION && request.migration===MIGRATION, update);
  check(Number.isSafeInteger(request.created) && request.created<=Date.now()+CLOCK && request.created+WINDOW>Date.now(), expired);
  let key;
  try { key = await crypto.subtle.importKey("spki",raw(request.publicKey),rsa,false,["encrypt"]); } catch { /* invalid key */ }
  check(key?.algorithm.modulusLength===2048,"Prepare a new desktop pairing file.");
  const {workspace,publicKey,version,migration,device,id,created} = request;
  const identity = {workspace,publicKey,version,migration,device,id,origin,code:(await digest(raw(publicKey))).slice(0,24)};
  const hash = await digest(encode(token));
  return {identity,key,request,expires:created+WINDOW,code:hash.slice(0,4)+"-"+hash.slice(4,8)+"-"+hash.slice(8,12)};
}

async function webContext(db) {
  const business = await getBusinessProfile(db);
  const shops = (await db.prepare("SELECT orgId,name FROM orgs ORDER BY orgId").all()).results;
  const context = {business:business.name || "Business name not set",shops};
  return {...context,scope:await digest(encode(JSON.stringify(context)))};
}

async function post(origin,packet) {
  const abort=new AbortController(), timer=setTimeout(()=>abort.abort(),90000);
  try {
    const response=await fetch(webOrigin(origin)+"/api/orders",{
      method:"POST", redirect:"manual",credentials:"omit",signal:abort.signal,
      headers:{"content-type":"application/json",origin},
      body:JSON.stringify({action:"hybridExchange",op:"approvalTransport",...packet})
    });
    check(response.status<300 || response.status>=400,unavailable);
    const result=await readBodyWithLimit(response,30*1024*1024);
    check(!result.tooLarge,"This transfer is too large. Use offline exchange.");
    const data=JSON.parse(new TextDecoder().decode(result.bytes));
    check(response.ok && data?.status==="ok",typeof data?.message==="string" ? data.message.slice(0,500) : unavailable);
    return data;
  } catch (e) {
    if (e?.exchange) throw e;
    check(false,unavailable);
  } finally { clearTimeout(timer); }
}
// Match the browser digest exactly. The session proof also carries the
// current administrator, cookie and a five-minute expiry.
export async function devicePurpose(b) {
  return "device:"+await digest(encode(JSON.stringify([b.op,b.id,b.token,b.scope,b.code,b.request,b.stock,b.gifts])));
}
async function verifyOwner(db,env,request,me,body) {
  const user=await getUserById(db,me.id);
  check(user?.status==="active" && user.role==="admin" && typeof body.password==="string" && body.password.length,"Enter your current administrator password.");
  const wrong=await checkCurrentPassword(env,request,user,body.password);
  if (wrong) check(false,(await wrong.json()).message || "Sign in again and retry.");
}

export { VERSION,MIGRATION,CLOCK,DURATION,rsa,encode,b64,raw,digest,tokenFor,check,expired,update,unavailable,uuid,validTime,webOrigin,parseLink,webContext,post,verifyOwner };
