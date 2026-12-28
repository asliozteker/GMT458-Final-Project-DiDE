<#
.SYNOPSIS
  Reproducible Apache JMeter benchmark suite for DiDE Web-GIS optimizations.
.DESCRIPTION
  Runs 6 controlled load-test experiments against a running DiDE instance:
    1. Events API (Cold / ?nocache=1, 50 concurrent threads)
    2. Events API (Warm ETag + pre-gzipped cache, 50 concurrent threads)
    3. Events API (CSV-parameterized PostGIS BBOX viewport queries, 50 concurrent threads)
    4. Legacy Monolithic GeoJSON (/api/public/geo/buildings - 45,947 polygons, 10 concurrent threads)
    5. PostGIS Native ST_AsMVT Vector Tiles (Cold / ?nocache=1, CSV z/x/y, 50 concurrent threads)
    6. PostGIS Native ST_AsMVT Vector Tiles (Warm LRU Tile Cache, CSV z/x/y, 50 concurrent threads)
#>
param(
  [string]$JmeterBin = "jmeter.bat",
  [string]$HostName = "localhost",
  [int]$Port = 3000,
  [int]$Duration = 25,
  [int]$Rampup = 5,
  [string]$OutDir = ""
)

$ErrorActionPreference = "Stop"
$PerfDir = Split-Path -Parent $MyInvocation.MyCommand.Path
if ([string]::IsNullOrWhiteSpace($OutDir)) {
  $OutDir = Join-Path $PerfDir "results"
}
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null

Push-Location $PerfDir
try {
  $runs = @(
    @{ Name = "01_events_cold_50vu";      Jmx = "01_events_all_load_test.jmx";       Args = @("-Jthreads=50", "-Jrampup=$Rampup", "-Jduration=$Duration", "-Juse_bbox=false", "-Jnocache=1") },
    @{ Name = "02_events_warm_50vu";      Jmx = "01_events_all_load_test.jmx";       Args = @("-Jthreads=50", "-Jrampup=$Rampup", "-Jduration=$Duration", "-Juse_bbox=false", "-Jnocache=0") },
    @{ Name = "03_events_bbox_50vu";      Jmx = "01_events_all_load_test.jmx";       Args = @("-Jthreads=50", "-Jrampup=$Rampup", "-Jduration=$Duration", "-Juse_bbox=true",  "-Jnocache=1") },
    @{ Name = "04_legacy_geojson_10vu";   Jmx = "03_monolithic_geojson_baseline.jmx";Args = @("-Jthreads=10", "-Jrampup=$Rampup", "-Jduration=$Duration", "-Jlayer=buildings") },
    @{ Name = "05_mvt_tiles_cold_50vu";   Jmx = "02_mvt_vector_tiles_load_test.jmx"; Args = @("-Jthreads=50", "-Jrampup=$Rampup", "-Jduration=$Duration", "-Jnocache=1") },
    @{ Name = "06_mvt_tiles_warm_50vu";   Jmx = "02_mvt_vector_tiles_load_test.jmx"; Args = @("-Jthreads=50", "-Jrampup=$Rampup", "-Jduration=$Duration", "-Jnocache=0") }
  )

  foreach ($r in $runs) {
    $jtl = Join-Path $OutDir "$($r.Name).jtl"
    $dash = Join-Path $OutDir "$($r.Name)_report"
    if (Test-Path $jtl) { Remove-Item -Force $jtl }
    if (Test-Path $dash) { Remove-Item -Recurse -Force $dash }

    Write-Host "`n=== Running JMeter Scenario: $($r.Name) ===" -ForegroundColor Cyan
    $cmdArgs = @("-n", "-t", $r.Jmx, "-l", $jtl, "-e", "-o", $dash, "-Jhost=$HostName", "-Jport=$Port") + $r.Args
    & $JmeterBin @cmdArgs
    if ($LASTEXITCODE -ne 0) {
      throw "JMeter failed on scenario $($r.Name) with exit code $LASTEXITCODE"
    }
  }
  Write-Host "`nAll JMeter scenarios completed cleanly. Reports saved under: $OutDir" -ForegroundColor Green
} finally {
  Pop-Location
}
