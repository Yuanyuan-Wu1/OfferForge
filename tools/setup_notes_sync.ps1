[CmdletBinding(DefaultParameterSetName = 'Local')]
param(
    [string]$NotesDir,
    [Parameter(Mandatory, ParameterSetName = 'Connect')][string]$RemoteUrl,
    [Parameter(Mandatory, ParameterSetName = 'Create')][string]$GitHubRepo
)

$ErrorActionPreference = 'Stop'
$config = Get-Content -LiteralPath (Join-Path $PSScriptRoot '../config.json') -Raw -Encoding UTF8 | ConvertFrom-Json
if (-not $NotesDir) { $NotesDir = $config.notesDir }
$NotesDir = (Resolve-Path -LiteralPath $NotesDir).Path
if (-not (Test-Path -LiteralPath $NotesDir -PathType Container)) { throw 'NotesDir must be a directory.' }
$gh = (Get-Command gh -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source)
if (-not $gh -and (Test-Path -LiteralPath "$env:ProgramFiles\GitHub CLI\gh.exe")) {
    $gh = "$env:ProgramFiles\GitHub CLI\gh.exe"
}
if ($GitHubRepo -and -not $gh) { throw 'GitHub CLI (gh) not found in PATH or Program Files.' }
$branch = if ($config.sync.branch) { $config.sync.branch } else { 'main' }
$remote = if ($config.sync.remote) { $config.sync.remote } else { 'origin' }

function Invoke-NotesGit {
    & git -C $NotesDir @args
    if ($LASTEXITCODE -ne 0) { throw "Git failed: $($args[0]) (exit $LASTEXITCODE)" }
}

# Initialize at NotesDir itself, even if it sits inside a larger notes checkout.
if (-not (Test-Path -LiteralPath (Join-Path $NotesDir '.git'))) {
    Invoke-NotesGit init -b $branch
}
$current = Invoke-NotesGit symbolic-ref --short HEAD
if ($current -ne $branch) { throw "Switch the notes repository to '$branch' before running setup." }
$tracked = Invoke-NotesGit -c core.quotepath=false ls-files
if ($tracked | Where-Object { $_ -ne '.gitignore' -and $_ -notmatch '\.md$' }) {
    throw 'The notes repository already tracks files other than Markdown and .gitignore.'
}
$remotes = @(Invoke-NotesGit remote)
if ($GitHubRepo -and $remotes -contains $remote) { throw "Remote '$remote' already exists." }
if ($RemoteUrl -and $remotes -contains $remote) {
    $existing = Invoke-NotesGit remote get-url -- $remote
    if ($existing -cne $RemoteUrl) { throw "Remote '$remote' already points to a different repository." }
}

$ignorePath = Join-Path $NotesDir '.gitignore'
$ignore = if (Test-Path -LiteralPath $ignorePath) { [IO.File]::ReadAllText($ignorePath) } else { '' }
$rules = @('*_images/', '*.png', '*.jpg', '*.pdf', '.offerlib-*', '*.tmp')
$missing = @($rules | Where-Object { $_ -cnotin ($ignore -split '\r?\n') })
if ($missing.Count) {
    $prefix = if ($ignore -and -not $ignore.EndsWith("`n")) { "`n" } else { '' }
    [IO.File]::AppendAllText($ignorePath, $prefix + ($missing -join "`n") + "`n", [Text.UTF8Encoding]::new($false))
}

Invoke-NotesGit add -A -- .gitignore '*.md' ':!**/.*'
& git -C $NotesDir diff --cached --quiet
if ($LASTEXITCODE -eq 1) {
    Invoke-NotesGit commit -m 'chore: initialize Markdown notes sync'
} elseif ($LASTEXITCODE -ne 0) {
    throw 'Unable to inspect the staged notes.'
}

if ($GitHubRepo) {
    Push-Location -LiteralPath $NotesDir
    try {
        & $gh repo create $GitHubRepo --private --source . --remote $remote --push
        if ($LASTEXITCODE -ne 0) { throw 'Unable to create and push the private GitHub repository.' }
    } finally {
        Pop-Location
    }
} elseif ($RemoteUrl) {
    if ($remotes -notcontains $remote) { Invoke-NotesGit remote add -- $remote $RemoteUrl }
    Invoke-NotesGit push -u -- $remote $branch
}
