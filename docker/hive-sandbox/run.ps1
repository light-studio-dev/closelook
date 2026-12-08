# Start the demo container from the hive-sandbox base image on Docker Desktop.
# 1 CPU, 2 GB RAM, memory+swap equal to RAM, no extra privileges, no docker.sock.
# Requests --storage-opt size=3G. If the daemon rejects it, or accepts it without
# capping the filesystem, the script says so and still starts. A real cap does
# not cover the bind-mounted project directory.
# Requires SANDBOX_PROJECT_DIR. Does not publish ports.

$ErrorActionPreference = "Continue"

$Image = if ($env:HIVE_SANDBOX_IMAGE) { $env:HIVE_SANDBOX_IMAGE } else { "hive-sandbox-base" }
$Name = if ($env:HIVE_SANDBOX_CONTAINER) { $env:HIVE_SANDBOX_CONTAINER } else { "hive-sandbox-demo" }
$ProjectDir = $env:SANDBOX_PROJECT_DIR

if ($Image -notlike "hive-sandbox-*") {
    Write-Error "image name must start with hive-sandbox-: $Image"
    exit 1
}
if ($Name -notlike "hive-sandbox-*") {
    Write-Error "container name must start with hive-sandbox-: $Name"
    exit 1
}
if (-not $ProjectDir) {
    Write-Error "Set SANDBOX_PROJECT_DIR to the project directory to mount at /workspace."
    exit 1
}
if ($ProjectDir -match "[\r\n]") {
    Write-Error "SANDBOX_PROJECT_DIR must not contain a newline."
    exit 1
}
if (-not (Test-Path -LiteralPath $ProjectDir -PathType Container)) {
    Write-Error "SANDBOX_PROJECT_DIR is not a directory: $ProjectDir"
    exit 1
}

$ProjectDir = (Resolve-Path -LiteralPath $ProjectDir).Path
$Here = Split-Path -Parent $MyInvocation.MyCommand.Path
# Docker parses --mount as CSV. Quote the whole src=... field so a comma or a
# quote in the path stays inside that field.
$srcField = '"' + (("src=$ProjectDir") -replace '"', '""') + '"'
$MountSpec = "type=bind,$srcField,dst=/workspace"

docker container inspect $Name 1>$null 2>$null
if ($LASTEXITCODE -eq 0) {
    Write-Error "Container $Name already exists. Remove only that container: docker rm -f $Name"
    exit 1
}

if (-not (Get-Command bun -ErrorAction SilentlyContinue)) {
    Write-Error "bun is required to bundle the hive-sandbox agent before the image build."
    exit 1
}

$RepoRoot = (Resolve-Path (Join-Path $Here "..\..")).Path
Write-Host "Bundling hive-sandbox agent"
Push-Location (Join-Path $RepoRoot "packages\hive-sandbox-agent")
bun run bundle
$bundleExit = $LASTEXITCODE
Pop-Location
if ($bundleExit -ne 0) { exit $bundleExit }

Write-Host "Building $Image"
docker build -t $Image $Here
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

$runArgs = @(
    "run", "-d",
    "--name", $Name,
    "--cpus=1",
    "--memory=2g",
    "--memory-swap=2g",
    "--security-opt", "no-new-privileges:true",
    "--init",
    "--mount", $MountSpec,
    "-w", "/workspace"
)

# 3 GiB plus 64 MiB, in 1 KiB blocks. A real 3 GiB cap stays under this.
$DiskCapKib = 3 * 1024 * 1024 + 64 * 1024

function Report-Disk([string]$State) {
    if ($State -ne "requested") {
        Write-Host "Disk limit: not applied. The container is running without --storage-opt size=3G."
        return
    }
    $line = docker exec $Name df -P / | Select-Object -Last 1
    $kb = ($line -split "\s+")[1]
    if ($kb -match "^\d+$" -and [int64]$kb -gt $DiskCapKib) {
        Write-Host "Disk limit: docker accepted --storage-opt size=3G, but the root filesystem is ${kb}K, so this daemon did not enforce it."
    } elseif ($kb -match "^\d+$") {
        Write-Host "Disk limit: root filesystem is ${kb}K, within the 3 GiB cap."
    } else {
        Write-Host "Disk limit: docker accepted --storage-opt size=3G. Could not read the root filesystem size."
    }
    Write-Host "The cap, when it exists, does not cover the bind-mounted /workspace."
}

function Report-Workspace {
    $usage = docker exec $Name du -sh /workspace 2>&1 | Out-String
    if ($LASTEXITCODE -eq 0 -and $usage.Trim()) {
        Write-Host "Workspace: $($usage.Trim())"
    } else {
        Write-Host "Workspace: could not measure /workspace. Run: docker exec $Name du -sh /workspace"
    }
}

$diskLog = & docker @runArgs --storage-opt size=3G $Image 2>&1 | Out-String
$diskState = "rejected"
if ($LASTEXITCODE -eq 0) {
    Write-Host $diskLog
    $diskState = "requested"
} elseif ($diskLog -match "storage-opt|storage opt|pquota|xfs quota|quota") {
    Write-Host $diskLog
    Write-Host "Disk limit: the daemon rejected --storage-opt size=3G. Starting without it."
    docker rm -f $Name 1>$null 2>$null
    & docker @runArgs $Image
    $retry = $LASTEXITCODE
    if ($null -eq $retry -or $retry -ne 0) {
        Write-Host "Failed to start $Name without the disk limit."
        if ($retry -is [int] -and $retry -ne 0) { exit $retry }
        exit 1
    }
} else {
    Write-Host $diskLog
    Write-Host "Failed to start $Name."
    if ($LASTEXITCODE -is [int] -and $LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    exit 1
}
Report-Disk $diskState
Report-Workspace

Write-Host "Started $Name from $Image. $ProjectDir -> /workspace"
Write-Host "No host ports are published. next dev stays on 127.0.0.1:3000 inside the container."
