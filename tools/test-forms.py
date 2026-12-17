"""Exercise forms against an isolated browser and synthetic worker responses."""
from pathlib import Path
from playwright.sync_api import sync_playwright, expect

ui = Path(__file__).resolve().parents[1] / 'src/ui'
with sync_playwright() as p:
    browser = p.chromium.launch(channel='chrome')
    page = browser.new_page(viewport={'width': 320, 'height': 660})
    page.set_default_timeout(3000)
    page.route('**/*', lambda route: route.fulfill(content_type='text/html',body='<main></main>') if route.request.url.endswith('/') else route.fulfill(path=ui/route.request.url.split('/')[-1]))
    page.goto('http://forms.test/')
    page.evaluate("""async () => {
      const {showForm}=await import('./forms.js')
      const locale=await import('./i18n.js')
      window.orca={locale:'en-US'}
      locale.installLocale()
      window.toggle=locale.toggleLocale
      const root=document.querySelector('main')
      const rows=[{kind:'host',name:'dev',active:true},{kind:'cluster',parent:'dev',name:'lab',active:true}]
      const pods=['a','b'].map(key=>({pod:'job',container:key,uid:'new',phase:'Running'}))
      window.openForm=(kind,item)=>{
        window.saves=[]
        showForm({root,rows,aliases:[],request:async(m,p)=>{
          if(m==='roost.sshMethod')return {method:p.target==='proxy'?'ProxyCommand':'direct'}
          if(m==='roost.save')saves.push(p)
          return {pods,containers:['train','eval']}
        },saved:async()=>{},add:()=>{}},kind,item)
      }
    }""")
    button = lambda name: page.get_by_role("button", name=name, exact=True)
    for kind, label in [('docker','List running containers'),('pod','List Pods')]:
        page.evaluate('k=>openForm(k)',kind)
        button(label).click()
        boxes=page.get_by_role('checkbox')
        expect(boxes).to_have_count(2)
        boxes.nth(0).check()
        boxes.nth(1).check()
        page.evaluate('toggle()')
        button('添加').click()
        page.wait_for_function('saves.length===2')
        items=page.evaluate('saves.map(p=>p.item)')
        assert len({item['name'] for item in items})==2
        if kind=='pod':
            assert [item['uid'] for item in items]==['new','new']
            assert [item['container'] for item in items]==['a','b']
        else:
            assert [item['container'] for item in items]==['train','eval']
        page.evaluate('toggle()')
    page.evaluate("openForm('pod',{kind:'pod',name:'job',container:'a',pod:'job',parent:'lab',uid:'old'})")
    button('Check for a replacement Pod').click()
    button('Save').click()
    expect(page.get_by_role('alert')).to_have_text('Confirm the replacement Pod first')
    assert page.evaluate('saves.length')==0
    page.get_by_role('checkbox').check()
    button('Save').click()
    assert page.evaluate('saves[0].item.uid')=='new'
    page.evaluate("openForm('host')")
    address=page.locator('[name=target]')
    proxy=page.locator('input[type=checkbox]')
    expect(proxy).to_be_hidden()
    address.fill('proxy')
    address.blur()
    expect(proxy).to_be_visible()
    proxy.check()
    address.fill('direct')
    address.blur()
    expect(proxy).to_be_hidden()
    browser.close()
