// Offline only. Decode into a NEW private directory. Never execute recovered
// SQL or use untrusted bucket keys as paths. See docs/website-recovery.md.
import { quarantine } from "./restore-access.mjs";
import { createHash, createDecipheriv, pbkdf2Sync } from "node:crypto";
import { readFileSync, readdirSync, mkdirSync, writeFileSync, rmSync, renameSync,
  existsSync, mkdtempSync, appendFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";

function check(ok) {
  if(!ok) throw Error("The archive is damaged or incomplete.");
}
const ident=s=>'"'+s.replaceAll('"','""')+'"';
function sqlValue(v) {
  if(v===null) return "NULL";
  if(typeof v==="number" && Number.isFinite(v)) return String(v);
  if(Array.isArray(v)) return "X'"+Buffer.from(v).toString("hex")+"'";
  check(typeof v==="string");
  if(v.includes("\0")) return "CAST(X'"+Buffer.from(v).toString("hex")+"' AS TEXT)";
  return "'"+v.replaceAll("'","''")+"'";
}
function writeDatabase(dir,snapshot) {
  const lines=["PRAGMA defer_foreign_keys=ON;"];
  const {schema,sequence,tables}=snapshot;
  for(const item of schema) if(item.type==="table") lines.push(item.sql+";");
  function rows(name,set) {
    for(const row of set) {
      // SQLite computes generated columns itself when it imports the order.
      const keys=Object.keys(row).filter(k=>name!=="orders" || !["shipState","shipZip"].includes(k));
      lines.push("INSERT INTO "+ident(name)+"("+keys.map(ident)+") VALUES("+keys.map(k=>sqlValue(row[k]))+");");
    }
  }
  for(const table of tables) rows(table.name,table.rows);
  lines.push("DELETE FROM sqlite_sequence;");
  rows("sqlite_sequence",sequence);
  for(const item of schema) if(item.type!=="table") lines.push(item.sql+";");
  lines.push(quarantine(new Set(tables.map(t=>t.name))));
  writeFileSync(join(dir,"database.sql"),lines.join("\n")+"\n",{mode:0o600});
}
function decrypt(source,index,hash,key) {
  check(/^[0-9a-f]{64}$/.test(hash));
  const payload=readFileSync(join(source,index+"-"+hash+".odd"));
  check(createHash("sha256").update(payload).digest("hex")===hash);
  const {header,data}=JSON.parse(payload);
  check(header.version===1 && header.index===index);
  const bytes=Buffer.from(data,"base64");
  const aes=createDecipheriv("aes-256-gcm",key,Buffer.from(header.iv,"base64"));
  aes.setAAD(Buffer.from(JSON.stringify(header)));
  aes.setAuthTag(bytes.subarray(-16));
  const plain=Buffer.concat([aes.update(bytes.subarray(0,-16)),aes.final()]);
  return {header,record:JSON.parse(plain)};
}
export function extract(source,destination,password) {
  if(existsSync(destination)) throw Error("Choose a new output directory.");
  const chunks=readdirSync(source).map(name=>/^(\d+)-([a-f0-9]{64})\.odd$/.exec(name)).filter(Boolean);
  check(chunks.length>0);
  chunks.sort((a,b)=>Number(b[1])-Number(a[1]));
  const [,last,tip]=chunks[0];
  check(Number(last)<chunks.length);
  const {header}=JSON.parse(readFileSync(join(source,chunks[0][0])));
  const key=pbkdf2Sync(password,Buffer.from(header.salt,"base64"),100000,32,"sha256");
  const chain=[];
  let hash=tip;
  for(let i=Number(last);i>=0;i--) {
    const page=decrypt(source,i,hash,key);
    check(header.id===page.header.id && header.salt===page.header.salt);
    if(i===Number(last)) check(page.record.type==="complete");
    else check(i===0?page.record.type==="database":["file","discard"].includes(page.record.type));
    chain[i]=hash;
    hash=page.header.previous;
  }
  check(hash==="");
  const temp=mkdtempSync(destination+".partial-");
  try {
    const files=[];
    const {origin,database,at,snapshot}=decrypt(source,0,chain[0],key).record;
    if(database.source==="desktop") writeDatabase(temp,snapshot);
    let offset=0,meta;
    for(let i=1;i<chain.length-1;i++) {
      const {record}=decrypt(source,i,chain[i],key);
      if(record.type==="discard") {
        check(offset>0 && meta.key===record.key && meta.binding===record.binding);
        rmSync(join(temp,meta.file));
        files.pop();
        offset=0;
        continue;
      }
      if(!offset) {
        meta={file:"file-"+files.length,binding:record.binding,key:record.key,size:record.size,
          httpMetadata:record.httpMetadata,customMetadata:record.customMetadata};
        files.push(meta);
      }
      check(offset===record.offset && meta.key===record.key && meta.binding===record.binding && meta.size===record.size);
      const bytes=Buffer.from(record.content,"base64");
      appendFileSync(join(temp,meta.file),bytes,{mode:0o600});
      offset+=bytes.length;
      if(offset===meta.size) offset=0;
    }
    check(offset===0);
    writeFileSync(join(temp,"manifest.json"),JSON.stringify({origin,database,at,files},null,2),{mode:0o600});
    renameSync(temp,destination);
    return {origin,database,at,files};
  } catch(e) { rmSync(temp,{recursive:true,force:true});throw e; }
}

if(process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  const [source,destination]=process.argv.slice(2);
  if(!source || !destination || !process.stdin.isTTY) throw Error("Run in a terminal with the archive folder and a new output folder.");
  const rl=createInterface({input:process.stdin,output:new Writable({write(chunk,enc,done){done();}}),terminal:true});
  try {
    process.stdout.write("Web administrator password used at approval (hidden) ");
    const password=await rl.question("");
    const {database,files}=extract(source,destination,password);
    console.log("\nVerified",files.length,"files. Database source",database.source);
  } catch {
    console.error("\nExtraction failed. Check the original password, archive and output folder.");
    process.exitCode=1;
  } finally {rl.close();}
}
