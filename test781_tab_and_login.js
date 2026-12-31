const {JSDOM}=require("jsdom"), assert=require("node:assert/strict"), fs=require("fs");
(async()=>{
  const {window:w}=new JSDOM('<main><input id="custName" value="Sam"><input id="custContact" value="sam@example.com"></main>',{url:'https://shop.example.org',runScripts:'outside-only'});
  const js=fs.readFileSync('public/storefront.js','utf8');
  Object.assign(w,{cart:[{}],currentOrg:{orgId:"s"},currentOrgId:"s",deliveryOptId:"bike",discountInput_:"FIRST",
    discountApplied_:[{code:"SECOND"}],giftNumber_:"PRIVATE",discountBoxOn_:()=>true});
  w.eval(js.slice(js.indexOf('function cartKey_'),js.indexOf('function saveCart_')));
  w.dispatchEvent(new w.Event("pagehide"));
  assert.equal(w.shopTab_('draft').email,'sam@example.com');
  assert.ok(!JSON.stringify(w.shopTab_('draft')).includes('PRIVATE'));
  w.deliveryOptId=null;
  w.restoreCheckoutTab_();
  assert.equal(w.deliveryOptId,'bike');
  assert.match(w.discountMsg_,/FIRST, SECOND/);
  w.currentOrg.orgId="other";
  assert.equal(w.shopTab_('draft').email,undefined);
  w.currentOrg.orgId="s";
  w.sessionStorage.setItem('draft:cart:s','{"email":"old","until":1}');
  assert.equal(w.shopTab_('draft').email,undefined);
  w.cart=[];
  w.shopTab_("receipt",{text:"<img src=x> Pay by check"});
  const main=w.document.querySelector("main");
  w.paymentReminder_(main);
  assert.equal(main.querySelector("img"),null);
  assert.match(main.textContent,/Pay by check/);
  main.querySelector("button").click();
  assert.equal(w.shopTab_("receipt").text,undefined);
  const admin=fs.readFileSync("public/admin.js","utf8");
  const prompts=[];
  Object.assign(w,{loadStoredSession:()=>null,adminDesktop_:()=>false,_adminSignInEmail:"me@example.org",
    promptAdminPassphrase:o=>{prompts.push(o);return prompts.length===1?"bad":""},
    adminSessionPost_:async()=>({message:"Unauthorized"})});
  w.eval(admin.slice(admin.indexOf('async function adminLoginOnce_()'),admin.indexOf('// The orders of an answer')));
  assert.equal(await w.adminLoginOnce_(),"");
  assert.equal(prompts.length,2);
  assert.equal(prompts[1].email,"me@example.org");
  assert.match(prompts[1].error,/match/);
  w.close();
  console.log("Cart recovery, receipt dismissal, expiry and sign-in retry passed");
})().catch(e=>{console.error(e);process.exitCode=1});
