/*
 * Exercise the packaged accent surface and the same package under an external identity.
 * The integration driver supplies a signed-in test page and the public package tools.
 */
import assert from 'node:assert/strict';

export async function catalog({desktop, mark, bundle, bundleToPackage}) {
  mark('plugin consent, local switch, detail and log isolation');
  await desktop.getByRole('link',{name:'插件',exact:true}).click();
  await desktop.getByRole('button',{name:'我已了解，进入插件管理'}).click();
  const palette = desktop.locator('[data-plugin="closechat.palette"]');
  const toggle = palette.getByRole('switch');
  await toggle.waitFor();
  assert.equal(await toggle.isChecked(),true);
  await toggle.press('Space');
  await palette.locator('input:not(:checked)').waitFor({state:'attached'});
  await palette.getByRole('button',{name:'详情'}).click();
  await desktop.getByText('README.md',{exact:true}).waitFor();
  await desktop.getByText('本地偏好',{exact:true}).waitFor();
  await desktop.getByRole('link',{name:'日志',exact:true}).click();
  const pluginLog = desktop.getByRole('log',{name:'运行事件'});
  await pluginLog.getByText(/closechat.palette.*已保存本机配置/).waitFor();
  assert.ok(!(await pluginLog.innerText()).includes('plugin.access'));
  await desktop.getByRole('link',{name:'插件',exact:true}).click();
  await desktop.getByRole('link',{name:'插件管理',exact:true}).first().click();
  assert.equal(await toggle.isChecked(),false);
  await toggle.press('Space');
  await palette.locator('input:checked').waitFor({state:'attached'});

  mark('portable palette passes through package review and QuickJS');
  await desktop.getByRole('button',{name:'安装',exact:true}).click();
  const external={...bundle,id:'fixture.palette',name:'夹具色板'};
  await desktop.locator('input[type=file][accept=".ccplug"]').setInputFiles({
    name:'closechat.plugin.ccplug',mimeType:'application/zip',buffer:Buffer.from(bundleToPackage(external)),
  });
  await desktop.getByText('本地偏好',{exact:true}).waitFor();
  await desktop.getByRole('button',{name:'审核安装'}).click();
  await desktop.getByRole('dialog').getByRole('button',{name:'确认安装'}).click();
  const installed=desktop.locator('[data-plugin="fixture.palette"]');
  await installed.getByRole('switch').press('Space');
  await installed.locator('input:checked').waitFor({state:'attached'});
  await installed.getByRole('button',{name:'详情'}).click();
  await desktop.getByRole('button',{name:'卸载',exact:true}).click();
  await desktop.locator('[role=dialog],[role=alertdialog]').getByRole('button',{name:/确认|确定|卸载/}).click();
  await palette.waitFor();
  assert.equal(await installed.count(),0);
  await desktop.getByRole('link',{name:'消息',exact:true}).click();
  await desktop.getByRole('textbox',{name:'输入消息'}).waitFor();
}

export async function surface({frame, events, width}) {
  const options = frame.getByRole('button');
  await options.first().waitFor();
  assert.equal(await options.count(), 6);
  await options.nth(1).press('Enter');
  await frame.locator('button[aria-pressed=true]').filter({hasText:await options.nth(1).innerText()}).waitFor();
  assert.ok(await options.nth(1).evaluate(node=>node===document.activeElement),'keyboard focus lost');
  assert.equal(events.find(item=>item.method==='theme.setAccent')?.args.id,'closechat.palette/teal');
  assert.ok(await frame.locator('body').evaluate(node=>node.scrollWidth<=innerWidth), 'palette overflow at '+width);
  assert.equal(await frame.locator('style[data-closechat-ui]').count(),0);
}
