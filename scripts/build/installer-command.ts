import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

const windows = process.platform==='win32';

export function verifiedPowerShell(digest:string) {
  return [
    "$hash=[BitConverter]::ToString([Security.Cryptography.SHA256]::Create().ComputeHash($bytes)).Replace('-','')",
    "if ($hash -ne '"+digest+"') { throw 'Installer SHA-256 mismatch' }",
    '& ([scriptblock]::Create([Text.Encoding]::UTF8.GetString($bytes).TrimStart([char]0xfeff))) @params',
  ];
}

export function windowsShell() {
  const system = join(process.env.SystemRoot || 'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe');
  if (existsSync(system)) return system;
  if (spawnSync('pwsh.exe',['-NoProfile','-Command','exit 0'],{windowsHide:true,timeout:10000}).status===0) return 'pwsh.exe';
  throw Error('找不到 Windows PowerShell 或 PowerShell 7，请检查系统组件和 PATH。');
}

// Pass paths as data, including spaces and quotes. The script block is created
// from the same UTF-8 bytes that were hashed by the local release renderer.
export function installerCommand(directory:string,options:Record<string,string|boolean|undefined>,env:NodeJS.ProcessEnv,digest?:string) {
  const file=join(directory,windows?'install.ps1':'install.sh');
  if (!windows) {
    const args=[file];
    for (const [key,value] of Object.entries(options)) {
      if (!value) continue;
      args.push('--'+key.replace(/[A-Z]/g,(letter,i)=>(i?'-':'')+letter.toLowerCase()));
      if (value!==true) args.push(value);
    }
    return {command:'bash',args,env};
  }
  if (!digest || !/^[a-f0-9]{64}$/.test(digest)) throw Error('缺少安装脚本摘要。');
  const command = [
    "$ErrorActionPreference='Stop'",
    '[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)',
    '$inputData=ConvertFrom-Json $env:CLCT_LOCAL_INSTALL',
    'Remove-Item Env:CLCT_LOCAL_INSTALL',
    '$bytes=[IO.File]::ReadAllBytes($inputData.file)',
    '$params=@{}',
    'foreach ($item in $inputData.options.PSObject.Properties) { $params[$item.Name]=$item.Value }',
    ...verifiedPowerShell(digest),
  ].join('; ');
  return {command:windowsShell(),args:['-NoProfile','-Command',command],
    env:{...env,CLCT_LOCAL_INSTALL:JSON.stringify({file,options})}};
}
