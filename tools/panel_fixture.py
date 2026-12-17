"""Serve only the local sidebar and fictional targets to browser tests and docs."""
from pathlib import Path

ui = Path(__file__).resolve().parents[1] / 'src/ui'
mock = """
window.calls=[]
const now = Date.now
window.offset = 0
Date.now = () => now() + window.offset
window.orca={plugin:{request:async (method,params)=>{
  calls.push([method,params])
  if(method==='setup.status')return {files:{cli:'installed',claude:'missing',codex:'missing'},granted:1,onPath:true}
  if(method==='setup.probe')return {count:11}
  const {demoRows,demoGpu}=await import('./demo.js')
  const rows=demoRows()
  if(method==='roost.list')return {rows:window.empty?[]:rows.map(r=>({...r,key:'key-'+r.name})),aliases:['one','two']}
  if(method==='roost.project')return {workspaceId:'id',name:'work'}
  if(method==='roost.gpus'){
    if(window.failed)throw Error('offline')
    const data=demoGpu(rows.find(row=>row.name===params.name))
    if(data.devices[0].claimed) Object.assign(data.devices[0],{
      owner:'demo',purpose:'smoke',expiresAt:'2030-01-01T00:00:00Z'
    })
    return data
  }
  if(method==='roost.docker')return {containers:[{name:'kernel',image:'cuda:12.8',state:'running'}]}
  if(method==='roost.action')return {pods:[{pod:'train-0',container:'worker',phase:'Running'}],containers:['lab'],output:'dev'}
  return {}
}}}
"""

def load_panel(page, locale="zh-CN"):
    def respond(route):
        url = route.request.url
        if not url.startswith("http://panel.test/"):
            return route.abort()
        path = ui / url.rsplit("/", 1)[-1]
        if path.resolve().parent != ui or not path.is_file():
            return route.abort()
        route.fulfill(path=path)

    page.route("**/*", respond)
    page.add_init_script(mock + f"\nwindow.orca.locale = {locale!r}")
    page.goto("http://panel.test/panel.html")
