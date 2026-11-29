// VM stubs exercise original handlers without spawning trackers, cameras, or a server.
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert/strict');
const {EventEmitter} = require('events');
const root = path.resolve(__dirname, '..');
const {copyCsvSnapshot, exportJson} = require('../src/exportHelper');
async function main() {
  const dir = fs.mkdtempSync(path.join(__dirname, 'fixtures-'));
  try {
    const src = path.join(dir, 'source.csv');
    fs.writeFileSync(src, '\uFEFFa,b\r\n1,2\r\n3,unfinished');
    const csv = path.join(dir, 'copy.csv');
    const json = path.join(dir, 'copy.json');
    await copyCsvSnapshot(src,csv);
    await exportJson(src,json);
    assert.equal(fs.readFileSync(csv,'utf8'), '\uFEFFa,b\r\n1,2\r\n');
    assert.deepEqual(JSON.parse(fs.readFileSync(json,'utf8')), [{a:1,b:2}]);
    console.log('Snapshot/JSON partial-tail + BOM + CRLF: PASS');
  } finally {
    fs.rmSync(dir,{recursive:true,force:true});
  }
  const source = fs.readFileSync(path.join(root,'renderer/renderer.js'),'utf8');
  const exportFn = source.slice(source.indexOf('window.exportFile ='),source.indexOf('// Action Buttons'));
  const browser = {window:{location:{}}, console};
  vm.runInNewContext(exportFn,browser);
  await browser.window.exportFile('kinematics_2000-01-01.csv','csv');
  console.log('historical_export_redirect='+browser.window.location.href);

  let handler;
  const proc = new EventEmitter();
  proc.stdout = new EventEmitter();
  let commands=[];
  proc.stdin = {write(command){commands.push(command);}};
  const fakeHttp = {createServer(fn){handler=fn;return {listen(){}};}};
  const webEnv = {require(name){
    if(name==='http')return fakeHttp;
    if(name==='child_process')return {spawn:()=>proc};
    return require(name.startsWith('./')?path.join(root,name):name);
  },__dirname:root, console, process:{on(){}}, URL, setTimeout};
  vm.runInNewContext(fs.readFileSync(path.join(root,'web-server.js'),'utf8'),webEnv);
  console.log('tracker_spawn_error_listeners='+proc.listenerCount('error'));
  const req = new EventEmitter();
  Object.assign(req,{url:'/api/stream',headers:{host:'localhost:3838'},method:'GET'});
  let writes=0;
  handler(req,{writeHead(){},write(){writes++;return false;}});
  for(let i=0;i<100;i++)proc.stdout.emit('data',Buffer.from('{"type":"telemetry"}\n'));
  console.log('sse_writes_despite_backpressure='+writes);
  handler({url:'/api/mode?mode=10MS%0ASTOP',headers:{host:'localhost:3838'},method:'POST'},
          {writeHead(){},end(){}});
  console.log('mode_command_written='+JSON.stringify(commands.at(-1)));
}
main().catch(e=>{console.error(e);process.exitCode=1;});
