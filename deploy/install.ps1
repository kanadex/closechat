# Generated for a tagged release. Keep all changes scoped to this invocation.
[CmdletBinding()]
param(
  [string]$Prefix = (Join-Path $HOME '.closechat'),
  [string]$Archive,
  [string]$Mirror = $env:CLCT_MIRROR,
  [string]$NodeMirror = $env:CLCT_NODE_MIRROR,
  [string]$Registry,
  [switch]$Portable,
  [switch]$Upgrade,
  [switch]$Repair,
  [switch]$NoAutoInstall,
  [switch]$DownloadOnly,
  [switch]$DryRun
)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false
$version = '@VERSION@'
$nodeVersion = '@NODE@'
$expected = '@WINDOWS@'
$bytes = '@WINDOWSSIZE@'
$official = '@RELEASES@'
if (!$Mirror) { $Mirror = '@MIRROR@' }
if (!$NodeMirror) { $NodeMirror = '@NODEMIRROR@' }
$archiveName = "closechat-$version-windows.zip"
$relative = "v$version/$archiveName"
$interactive = ![Console]::IsErrorRedirected -and $env:TERM -ne 'dumb'
function Write-InstallLine([string]$Text, [int]$Color = 0) {
  if ($Color -and $interactive -and !$env:NO_COLOR -and $Host.UI.SupportsVirtualTerminal) {
    $esc = [char]27
    $Text = "$esc[$($Color)m$Text$esc[0m"
  }
  [Console]::Error.WriteLine($Text)
}
if ($expected -notmatch '^[0-9a-f]{64}$') { throw '请从安装站点获取对应版本的脚本。' }
foreach ($endpoint in @($Mirror, $NodeMirror, $Registry)) {
  if ($endpoint -and $endpoint -cnotmatch '\Ahttps://[A-Za-z0-9.-]+(:[0-9]+)?(/[a-zA-Z0-9._~/-]*)?\z') {
    throw '请使用 HTTPS 源地址，不附带账号或查询参数。'
  }
}
$record = Join-Path $HOME '.closechat\managed-prefix'
if (!$Portable -and !$PSBoundParameters.ContainsKey('Prefix') -and [IO.File]::Exists($record)) {
  $Prefix = [IO.File]::ReadAllText($record).TrimEnd("`r","`n")
}
if ($Prefix -notmatch '^[A-Za-z]:[\\/]') { throw '请指定安装目录的绝对路径。' }
$machine = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
$arch = switch ($machine) {
  'AMD64' { 'x64' }
  'ARM64' { 'arm64' }
  default { throw '需要 x64 或 arm64 处理器。' }
}
$nodeHash = if ($arch -eq 'x64') { '@WINX64@' } else { '@WINARM64@' }
function Write-InstallStep([string]$Message,[int]$Color=36) {
  Write-InstallLine ("[{0:HH:mm:ss}] [CloseChat] {1}" -f [DateTime]::Now,$Message) $Color
}
if ($Repair -and $Upgrade) { throw '请单独选择 -Upgrade 或 -Repair。' }
if (!$DryRun -and !$DownloadOnly -and (Test-Path -LiteralPath (Join-Path $Prefix 'install.lock'))) {
  throw '安装目录已锁定，请核对上一次安装。'
}
function Enable-SessionCommands {
  $bin = Join-Path $Prefix 'bin'
  if (!$Portable -and ($env:PATH -split ';') -notcontains $bin) { $env:PATH = "$bin;$env:PATH" }
}
$confirmedSlot = ''
$active = Join-Path $Prefix 'active'
if (!$DryRun -and !$DownloadOnly -and !$Repair -and !$Archive -and [IO.File]::Exists($active)) {
  $slot = [IO.File]::ReadAllText($active).Trim()
  if ($slot -cnotmatch '^[a-zA-Z0-9-]+$') { throw '请核对安装目录中的 active 文件。' }
  $current = Join-Path $Prefix "versions\$slot"
  $receipt = Join-Path $current '.clct-archive-sha256'
  if ([IO.File]::Exists($receipt) -and [IO.File]::ReadAllText($receipt).Trim() -ceq $expected) {
    foreach ($file in '.env','.local\secrets.env','.local\keys\server-rsa.pem') {
      if (![IO.File]::Exists((Join-Path $Prefix "instance\$file"))) { throw '缺少实例配置或密钥，请从备份恢复。' }
    }
    Write-InstallStep "已安装 CloseChat $version  $Prefix" 32
    if (!$Portable -and !$Upgrade -and ![Console]::IsInputRedirected -and ![Console]::IsErrorRedirected) {
      Write-InstallLine "`n覆盖安装" 36
      Write-InstallLine '  保留配置、密钥和数据，重新下载程序并安装依赖。'
      Write-InstallLine '  切换时短暂停服，自动恢复此前运行的托管服务。'
      do {
        $answer = (Read-Host "`n  [Y/回车] 覆盖安装（保留数据）    [N] 取消").Trim()
        if ($answer -notmatch '^[yn]?$') { Write-InstallLine '  请输入 Y 或 N。' }
      } until ($answer -match '^[yn]?$')
      if ($answer -ne 'n') {
        $Repair = $true
        $confirmedSlot = $slot
      }
    }
    if (!$Repair) {
      foreach ($file in 'bin\clct.cmd','bin\closechat.cmd',"versions\$slot\runtime\node.exe","versions\$slot\packages\api-server\dist\cli.js") {
        if (![IO.File]::Exists((Join-Path $Prefix $file))) { throw '启动文件缺失，请重新运行安装脚本并选择覆盖安装，或使用 -Repair。' }
      }
      Enable-SessionCommands
      Write-InstallLine "  配置和服务保持不变。查看状态请运行`n  & '$($Prefix.Replace("'","''"))\bin\closechat.cmd' status"
      return
    }
  }
}
function Test-InstallHost {
  $missing = @()
  $networkRequired = !$Archive -or (!$DownloadOnly -and !$ready -and !$NoAutoInstall)
  $extractor = 'tar.exe'
  if ($networkRequired -and !(Get-Command curl.exe -CommandType Application -ErrorAction SilentlyContinue)) {
    $missing += 'curl.exe'
    Write-InstallLine '  请检查 Windows 系统组件或将 curl.exe 所在目录加入当前会话。可先运行 Get-Command curl.exe。'
  }
  if (!$DownloadOnly -and ![IO.File]::Exists("$env:SystemRoot\System32\tar.exe")) {
    $extractor = '.NET ZIP'
    try { Add-Type -AssemblyName System.IO.Compression.FileSystem -ErrorAction Stop }
    catch { $missing += 'tar.exe 或 .NET ZIP 组件' }
  }
  if ($missing.Count) {
    Write-InstallLine ("  缺少基础工具  " + ($missing -join ', '))
    if (!$DryRun) { throw '请补齐以上系统工具后重试。' }
  }
  if (!$DownloadOnly) {
    if (!$missing.Count) {
      $tools = @('SHA-256', $extractor)
      if ($networkRequired) { $tools += 'curl.exe' }
      Write-InstallStep ("基础工具已就绪  Windows $arch    " + ($tools -join '  ')) 32
    }
    if ($ready) {
      Write-InstallLine ("  运行环境  Node.js " + (& node.exe --version) + "    $manager")
    } elseif ($NoAutoInstall) {
      Write-InstallLine '  请先安装 Node.js @ENGINE@ 和 @PNPM@，或允许安装器下载专用运行时。'
      if (!$DryRun) { throw '运行环境未就绪。' }
    } else {
      Write-InstallLine "  运行环境  将下载并校验 Node.js $nodeVersion (Windows $arch)，用 npx 准备 @PNPM@"
    }
  }
}
$supported = $false
$ready = $false
if (Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue) {
  & node.exe -e '@CHECK@'
  $supported = $LASTEXITCODE -eq 0
}
if ($supported -and !$DownloadOnly) {
  $manager = '@PNPM@'
  if (Get-Command pnpm.cmd -CommandType Application -ErrorAction SilentlyContinue) {
    $network = $env:COREPACK_ENABLE_NETWORK
    try {
      $env:COREPACK_ENABLE_NETWORK = '0'
      $installed = & pnpm.cmd --version 2>$null
      $ready = $LASTEXITCODE -eq 0 -and $installed -eq $manager.Substring(5)
    } catch { $ready = $false }
    finally { $env:COREPACK_ENABLE_NETWORK = $network }
  }
  if (!$ready -and !$NoAutoInstall -and (Get-Command npx.cmd -CommandType Application -ErrorAction SilentlyContinue)) {
    $ready = $true
    $manager = '@PNPM@（必要时通过 npx 获取）'
  }
}
if ($DryRun) {
  Write-InstallLine "CloseChat $version   Windows $arch"
  Write-InstallLine "  安装目录  $Prefix"
  Write-InstallLine "  发行包    $relative  ($bytes bytes)"
  Write-InstallLine "  SHA-256   $expected"
  $source = if ($Archive) { $Archive } elseif ($Mirror) { $Mirror.TrimEnd('/') + '/' + $relative } else { "$official/$relative" }
  Write-InstallLine "  来源      $source"
  if ($Mirror -and !$Archive) { Write-InstallLine "  备用      $official/$relative" }
  Test-InstallHost
  return
}
if (!$DownloadOnly -and (!$Portable -or $Upgrade) -and ([Console]::IsInputRedirected -or [Console]::IsErrorRedirected)) {
  throw '请在交互式终端中安装。'
}
Test-InstallHost
function Receive-ReleaseFile([string]$Primary, [string]$Origin, [string]$Path, [string]$File) {
  $flags = @('-q','--proto','=https','--proto-redir','=https','--retry','2','--connect-timeout','12','--speed-limit','256','--speed-time','40','--max-time','7200','-fL')
  if ([Console]::IsErrorRedirected) { $flags += '-sS' }
  if ($env:CLCT_CA_FILE) { $flags += @('--cacert', $env:CLCT_CA_FILE) }
  foreach ($base in @($Primary, $Origin)) {
    if (!$base) { continue }
    $url = $base.TrimEnd('/') + '/' + $Path
    if ($meter) {
      & node.exe $meter $File $bytes $url @flags
    } else {
      Write-InstallStep "正在下载 $($Path.Split('/')[-1])"
      Write-InstallLine "  $url"
      Write-InstallLine "  保存  $File"
      $elapsed = [Diagnostics.Stopwatch]::StartNew()
      $next = 0
      $lastSize = ''
      & curl.exe @flags --stderr - -o $File --write-out '  节点  %{remote_ip}:%{remote_port}   HTTP %{http_code}   %{size_download} B   %{speed_download} B/s   %{time_total} s\n' $url |
        ForEach-Object {
          if ($_ -match '^\s*\d+\s+\S+\s+\d+\s+(\S+)') {
            if ($elapsed.Elapsed.TotalSeconds -lt $next -or $Matches[1] -eq $lastSize) { return }
            $lastSize = $Matches[1]
            $next = $elapsed.Elapsed.TotalSeconds + 5
          }
          Write-InstallLine $_
        }
    }
    $rc = $LASTEXITCODE
    if ($rc -eq 0) { return }
    if ($rc -lt 0 -or $rc -ge 128) { throw '已取消下载。' }
    if ($rc -in 23,26,27) { throw '写入失败，请检查临时目录的权限和可用空间。' }
    if ($base -eq $Origin) { break }
    Write-InstallLine '  镜像下载失败，正在尝试官方源。'
  }
  throw '下载失败。请检查网络或改用 -Mirror、-NodeMirror，已有发行包可用 -Archive。'
}
function Assert-ReleaseFile([string]$File, [string]$Hash, [string]$Label) {
  $stream = [IO.File]::OpenRead((Get-Item -LiteralPath $File).FullName)
  $sha = [Security.Cryptography.SHA256]::Create()
  try { $actual = [BitConverter]::ToString($sha.ComputeHash($stream)).Replace('-', '') }
  finally { $sha.Dispose(); $stream.Dispose() }
  if ($Hash -notmatch '^[a-f0-9]{64}$' -or $actual -ne $Hash) {
    throw "$Label 校验失败，已停止安装。SHA-256 mismatch"
  }
  Write-InstallStep "${Label}校验通过。" 32
}
function Expand-CheckedZip([string]$FileName, [string]$Destination) {
  $directory = Join-Path $work $Destination
  [void][IO.Directory]::CreateDirectory($directory)
  if (![IO.File]::Exists("$env:SystemRoot\System32\tar.exe")) {
    [IO.Compression.ZipFile]::ExtractToDirectory((Join-Path $work $FileName), $directory)
    return
  }
  # tar.exe can replace characters outside the system code page with '?' in both path arguments.
  Push-Location -LiteralPath $work
  try {
    & "$env:SystemRoot\System32\tar.exe" -xf $FileName -C $Destination
    if ($LASTEXITCODE -ne 0) { throw "无法解压 $FileName（tar.exe 退出码 $LASTEXITCODE）。" }
  } finally {
    Pop-Location
  }
}
$parent = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\')
$work = Join-Path $parent ('clct-' + [Guid]::NewGuid().ToString('N'))
$oldPath = $env:PATH
$oldRegistry = $env:npm_config_registry
$oldDigest = $env:CLCT_ARCHIVE_SHA256
$oldSlot = $env:CLCT_REPAIR_SLOT
$oldMirror = $env:CLCT_MIRROR
[void](New-Item -ItemType Directory -Path $work)
try {
  if ($Registry) { $env:npm_config_registry = $Registry }
  $meter = $null
  if (!$Archive) {
    if ($supported) {
      $meter = Join-Path $work 'transfer.mjs'
      [IO.File]::WriteAllText($meter, @'
@TRANSFER@
'@, [Text.UTF8Encoding]::new($false))
    }
    $Archive = Join-Path $work $archiveName
    Receive-ReleaseFile $Mirror $official $relative $Archive
  } else {
    Write-InstallLine "  本地文件  $Archive"
    if (!$DownloadOnly) {
      $source = (Get-Item -LiteralPath $Archive).FullName
      $Archive = Join-Path $work $archiveName
      [IO.File]::Copy($source, $Archive)
    }
  }
  Assert-ReleaseFile $Archive $expected 'CloseChat 发行包'
  if ($DownloadOnly) { return }
  Write-InstallStep '正在解压发行包'
  $app = Join-Path $work 'app'
  Expand-CheckedZip $archiveName 'app'
  if (!$ready) {
    $bytes = 0
    $name = "node-v$nodeVersion-win-$arch"
    Receive-ReleaseFile $NodeMirror '@NODERELEASES@' "v$nodeVersion/$name.zip" "$work\node.zip"
    Assert-ReleaseFile "$work\node.zip" $nodeHash 'Node.js'
    Write-InstallStep "解压并检查 Node.js $nodeVersion 和 npx"
    Expand-CheckedZip 'node.zip' 'runtime'
    $env:PATH = "$work\runtime\$name;$env:PATH"
    & node.exe -e '@CHECK@'
    if ($LASTEXITCODE -ne 0) { throw '专用运行时无法启动，请核对 Windows 版本与处理器架构。' }
    & npx.cmd --version | Out-Null
    if ($LASTEXITCODE -ne 0) { throw '无法启动专用运行时的 npx.cmd。' }
    Write-InstallStep "Node.js $nodeVersion 已就绪" 32
  }
  $options = @('install',"--prefix=$Prefix")
  if ($Portable) { $options += '--portable' }
  if ($Upgrade) { $options += '--upgrade' }
  if ($Repair) { $options += '--repair' }
  $env:CLCT_ARCHIVE_SHA256 = $expected
  $env:CLCT_REPAIR_SLOT = $confirmedSlot
  $env:CLCT_MIRROR = $Mirror
  & node.exe "$app\packages\api-server\dist\cli.js" @options
  if ($LASTEXITCODE -ne 0) { throw "CloseChat exited with code $LASTEXITCODE" }
} finally {
  $env:CLCT_ARCHIVE_SHA256 = $oldDigest
  $env:CLCT_REPAIR_SLOT = $oldSlot
  $env:CLCT_MIRROR = $oldMirror
  $env:PATH = $oldPath
  $env:npm_config_registry = $oldRegistry
  if ([IO.Path]::GetDirectoryName([IO.Path]::GetFullPath($work)) -eq $parent -and
      [IO.Path]::GetFileName($work) -match '^clct-[0-9a-f]{32}$') {
    try { Remove-Item -LiteralPath $work -Recurse -Force }
    catch { Write-InstallLine "临时目录清理失败，请检查 $work" }
  }
}
Enable-SessionCommands
