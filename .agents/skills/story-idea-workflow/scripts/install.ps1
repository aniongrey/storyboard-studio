param(
  [string]$ProjectPath = 'E:\airi\storyboard-studio',
  [string]$CodexSkillsPath = (Join-Path $env:USERPROFILE '.codex\skills'),
  [switch]$SkipGlobal
)
$ErrorActionPreference = 'Stop'
$source = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$project = [IO.Path]::GetFullPath($ProjectPath)
if (!(Test-Path -LiteralPath (Join-Path $project 'server\main.mjs')) -or !(Test-Path -LiteralPath (Join-Path $project 'public\style.css'))) {
  throw '目标不是已核实的分镜工作台；请保留独立Skill包，指定正确项目路径后再安装。'
}
$skillTarget = Join-Path $project '.agents\skills\story-idea-workflow'
$pageTarget = Join-Path $project 'public\story-idea-workflow'
$testTarget = Join-Path $project 'test\story-idea-workflow.test.mjs'
$globalTarget = Join-Path ([IO.Path]::GetFullPath($CodexSkillsPath)) 'story-idea-workflow'
$targets = @($skillTarget, $pageTarget, $testTarget)
if (!$SkipGlobal) { $targets += $globalTarget }
foreach ($target in $targets) { if (Test-Path -LiteralPath $target) { throw "目标已存在，停止安装且不覆盖：$target" } }
function Copy-NewTree([string]$from, [string]$to) {
  [IO.Directory]::CreateDirectory($to) | Out-Null
  foreach ($item in Get-ChildItem -LiteralPath $from -Force) {
    $destination = Join-Path $to $item.Name
    if ($item.PSIsContainer) { Copy-NewTree $item.FullName $destination }
    else { [IO.File]::Copy($item.FullName, $destination, $false) }
  }
}
Copy-NewTree $source $skillTarget
Copy-NewTree (Join-Path $source 'assets\workbench') $pageTarget
[IO.Directory]::CreateDirectory((Split-Path -Parent $testTarget)) | Out-Null
$entry = @'
import { fileURLToPath } from 'node:url';
const previous = process.env.STORY_IDEA_TEST_PROJECT;
process.env.STORY_IDEA_TEST_PROJECT = fileURLToPath(new URL('../', import.meta.url));
try { await import('../.agents/skills/story-idea-workflow/scripts/project-test.mjs'); }
finally { if (previous === undefined) delete process.env.STORY_IDEA_TEST_PROJECT; else process.env.STORY_IDEA_TEST_PROJECT = previous; }
'@
$bytes = [Text.UTF8Encoding]::new($false).GetBytes($entry)
$stream = [IO.File]::Open($testTarget, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write)
try { $stream.Write($bytes, 0, $bytes.Length) } finally { $stream.Dispose() }
if (!$SkipGlobal) { Copy-NewTree $source $globalTarget }
Write-Output "新增项目Skill：$skillTarget"
Write-Output "新增页面：http://127.0.0.1:4318/story-idea-workflow/"
Write-Output "新增测试：$testTarget"
Write-Output '原有文件、项目AGENTS.md和用户作品均未覆盖。'
