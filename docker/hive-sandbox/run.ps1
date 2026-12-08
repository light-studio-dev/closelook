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
if (-not (Test-Path -LiteralPath $ProjectDir -PathType Container)) {
    Write-Error "SANDBOX_PROJECT_DIR is not a directory: $ProjectDir"
    exit 1
}

$ProjectDir = (Resolve-Path -LiteralPath $ProjectDir).Path
$Here = Split-Path -Parent $MyInvocation.MyCommand.Path

docker container inspect $Name 1>$null 2>$null
if ($LASTEXITCODE -eq 0) {
    Write-Error "Container $Name already exists. Remove only that container: docker rm -f $Name"
    exit 1
}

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
    "--mount", "type=bind,src=$ProjectDir,dst=/workspace",
    "-w", "/workspace"
)

function Report-Disk([string]$State) {
    if ($State -ne "requested") {
        Write-Host "Disk limit: not applied. The container is running without --storage-opt size=3G."
        return
    }
    $line = docker exec $Name df -P / | Select-Object -Last 1
    $kb = ($line -split "\s+")[1]
    if ($kb -match "^\d+$" -and [int64]$kb -gt 4194304) {
        Write-Host "Disk limit: docker accepted --storage-opt size=3G, but the root filesystem is ${kb}K, so this daemon did not enforce it."
    } elseif ($kb -match "^\d+$") {
        Write-Host "Disk limit: root filesystem is ${kb}K, within the 3 GiB cap."
    } else {
        Write-Host "Disk limit: docker accepted --storage-opt size=3G. Could not read the root filesystem size."
    }
    Write-Host "The cap, when it exists, does not cover the bind-mounted /workspace."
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
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
} else {
    Write-Host $diskLog
    exit $LASTEXITCODE
}
Report-Disk $diskState

Write-Host "Started $Name from $Image. $ProjectDir -> /workspace"
Write-Host "No host ports are published. next dev stays on 127.0.0.1:3000 inside the container."
