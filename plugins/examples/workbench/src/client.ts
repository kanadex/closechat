import type { ActivateClient, RunTool } from '@closechat/plugin-sdk';

export const activate: ActivateClient = manifest => ({
  page: manifest.client?.page ?? '请输入文字',
});

export const run: RunTool = input => {
  const text = input.replaceAll('\r\n','\n');
  return Array.from(text).length+' 个字符，'+(text ? text.split('\n').length : 0)+' 行';
};
