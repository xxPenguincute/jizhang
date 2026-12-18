import asyncio
from playwright.async_api import async_playwright
URL="http://127.0.0.1:8777/index.html"; OUT="/tmp/jz-build/"

SEED = """
(() => {
  const f = d => d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0');
  const day = n => { const d=new Date(); d.setDate(d.getDate()-n); return f(d); };
  const recs=[['expense',38.5,'餐饮',day(0),'公司楼下牛肉面'],['expense',12,'交通',day(0),'地铁'],
    ['expense',268,'购物',day(0),''],['expense',1280,'居住',day(1),'物业费'],
    ['expense',99,'娱乐',day(2),'电影票两张'],['expense',420,'医疗',day(4),'体检'],
    ['expense',200,'人情',day(6),'同事随礼'],
    ['expense',88,'餐饮',day(10),'周期分界前一天'],['expense',150,'购物',day(12),'上个周期的'],
    ['income',18600,'工资',day(7),'11月工资']];
  localStorage.setItem('jz_data_v1', JSON.stringify({version:1,settings:{startDay:10},
    records:recs.map((r,i)=>({id:'s'+i,type:r[0],amount:r[1],category:r[2],date:r[3],note:r[4],createdAt:Date.now()-i*1000}))}));
})();
"""

async def main():
    async with async_playwright() as p:
        b=await p.chromium.launch()
        ctx=await b.new_context(viewport={'width':390,'height':844},device_scale_factor=2,
                                is_mobile=True,has_touch=True,locale='zh-CN',color_scheme='light')
        pg=await ctx.new_page()
        errs=[]
        pg.on('pageerror', lambda e: errs.append('PAGEERROR: '+str(e)))
        pg.on('console', lambda m: errs.append('CONSOLE '+m.type+': '+m.text) if m.type=='error' else None)
        await pg.goto(URL,wait_until='networkidle')
        await pg.evaluate(SEED)
        await pg.reload(wait_until='networkidle')
        await pg.wait_for_timeout(600)
        await pg.screenshot(path=OUT+'A-cycle10.png')

        title = await pg.inner_text('#cycleTitle')
        sub   = await pg.inner_text('#cycleSub')
        exp   = await pg.inner_text('#sumExpense')
        print('周期标题 :', title)
        print('周期区间 :', sub)
        print('本周期支出:', exp)

        # 上一周期
        await pg.click('#prevCycle'); await pg.wait_for_timeout(400)
        print('上一周期 :', await pg.inner_text('#cycleTitle'), '|', await pg.inner_text('#cycleSub'),
              '| 支出', await pg.inner_text('#sumExpense'))
        # 下一周期按钮是否在当前周期被禁用
        await pg.click('#nextCycle'); await pg.wait_for_timeout(400)
        dis = await pg.get_attribute('#nextCycle','disabled')
        print('回到当前周期后，"下一周期"按钮禁用 =', dis is not None)

        # 设置页
        await pg.click('nav button[data-view="settings"]'); await pg.wait_for_timeout(400)
        await pg.screenshot(path=OUT+'B-settings.png')
        print('设置页提示 :', (await pg.inner_text('#cycleHint'))[:70], '...')

        # 键盘布局修复确认
        await pg.click('nav button[data-view="ledger"]')
        await pg.click('#fab'); await pg.wait_for_timeout(500)
        for k in ['1','2','3','.','4','5']:   # 测试两位小数上限
            await pg.click(f'.key[data-k="{k}"]')
        print('输入 123.45 后再按 5 ->', await pg.inner_text('#amountDisp'), '(应为 123.45，第三位被拒)')
        await pg.screenshot(path=OUT+'C-keypad.png')

        # 实际保存一笔，验证落到正确周期
        await pg.click('.catcell[data-n="餐饮"]')
        await pg.fill('#noteInput','自动化测试一笔')
        await pg.click('.key[data-k="ok"]'); await pg.wait_for_timeout(700)
        cnt = await pg.evaluate("JSON.parse(localStorage.getItem('jz_data_v1')).records.length")
        print('保存后记录总数 :', cnt, '(应为 11)')
        print('保存后本周期支出 :', await pg.inner_text('#sumExpense'))
        await pg.screenshot(path=OUT+'D-after-save.png')

        await b.close()
        print('JS 错误 :', errs if errs else '无')

asyncio.run(main())
