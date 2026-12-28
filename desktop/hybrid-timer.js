// One per application process. A wake request during a run is coalesced.
// Backup, restore, update and shutdown wait for the current check before closing D1.
function createHybridTimer(getServer, log, timers = {setTimeout,clearTimeout}) {
  let enabled=false, timer=null, running=null, wake=false, requested=false;
  function arm(delay) {
    timers.clearTimeout(timer);
    if (enabled) timer=timers.setTimeout(check,delay);
  }
  function check() {
    if (!enabled || running) return;
    const server=getServer();
    if (!server) { arm(2000); return; }
    const force=wake;
    wake=requested=false;
    let delay=60000;
    running=Promise.resolve().then(()=>server.runHybrid(force)).then(ms=>{
      if(Number.isFinite(ms)) delay=Math.max(1000,ms);
    }).catch(()=>log("Automatic sync could not run. Trying again in one minute.")).finally(()=>{
      running=null;
      if (enabled) arm(requested ? 1000 : delay);
    });
  }
  return {
    start(){ enabled=true; wake=true; arm(1000); },
    request(force=false){
      if(!enabled) return;
      wake=wake || force;
      requested=true;
      if(!running) arm(500);
    },
    async stop(){ enabled=false; timers.clearTimeout(timer); await running; },
  };
}
module.exports={createHybridTimer};
