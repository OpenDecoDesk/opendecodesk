import { webOrigin, check } from "./hybridApprovalCommon.js";
import { readBodyWithLimit } from "./fileUpload.js";
import { adminSubdomains, isDesktopEdition } from "./hostConfig.js";

const problem="We couldn’t find the website. Check the web admin address. If it’s correct, update the website before connecting.";
// Return only the configured host label for a recognized website. No session,
// approval token or desktop identity travels during address discovery.
export function addressHint(env,host) {
  if(isDesktopEdition(env) || !["locked","root","admin"].includes(host.kind)) return null;
  return {kind:host.kind,label:adminSubdomains(env)[0]};
}
async function probe(origin,send) {
  const abort=new AbortController(), timer=setTimeout(()=>abort.abort(),12000);
  try {
    const response=await send(origin+"/api/orders",{method:"POST",credentials:"omit",redirect:"manual",
      headers:{Origin:origin,"Content-Type":"application/json"},signal:abort.signal,
      body:JSON.stringify({action:"hybridExchange",op:"websiteAddress"})});
    check(response.ok,problem);
    const result=await readBodyWithLimit(response,1024);
    check(!result.tooLarge,problem);
    const info=JSON.parse(new TextDecoder().decode(result.bytes));
    check(info.status==="ok" && ["locked","root","admin"].includes(info.kind),problem);
    return info;
  } catch { check(false,problem); }
  finally {clearTimeout(timer);}
}
export async function resolveWebsite(value,send=fetch) {
  let u;
  try {u=new URL(value);} catch {check(false,problem);}
  check(!u.username && !u.password && !u.port,problem);
  const origin=webOrigin(u.origin);
  const info=await probe(origin,send);
  if(info.kind==="admin") return {url:origin};
  check(typeof info.label==="string" && /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(info.label),problem);
  const domain=info.kind==="locked"?u.hostname.split(".").slice(1).join("."):u.hostname.replace(/^www\./,"");
  check(domain.includes("."),problem);
  const url=webOrigin("https://"+info.label+"."+domain);
  check((await probe(url,send)).kind==="admin",problem);
  return {url};
}
