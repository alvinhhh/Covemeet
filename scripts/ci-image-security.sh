#!/usr/bin/env bash
set -euo pipefail

# Scan images already built by this job; never pull or rebuild a scan target.
readonly version=0.120.1
readonly checksum=0a9ee97ef5ae2ee953b0a80098105052e846cdbe319a57d808b519c33cd1343d
readonly url="https://github.com/anchore/grype/releases/download/v${version}/grype_${version}_linux_amd64.tar.gz"
readonly output=security-results/images
[[ $# -gt 0 ]] || { echo 'Supply name=local-image pairs.' >&2; exit 1; }
mkdir -p "$output"
revision=$(git rev-parse HEAD)
printf '{"revision":"%s","scannerVersion":"%s","scannerArchiveSha256":"%s"}\n' \
  "$revision" "$version" "$checksum" > "$output/scan.json"
temporary=$(mktemp -d)
trap 'rm -rf -- "$temporary"' EXIT
curl --fail --location --retry 1 --connect-timeout 15 --max-time 120 \
  "$url" --output "$temporary/grype.tar.gz"
printf '%s  %s\n' "$checksum" "$temporary/grype.tar.gz" | sha256sum --check --strict
tar -xzf "$temporary/grype.tar.gz" -C "$temporary" grype

# Validate the release inputs and the Linux/amd64 runtime independently of
# the scanner. The Alpine runtime receives a full scan without a VEX filter.
core_runtime_ready() {
  local reference=$1 image=$2 container='' result=0 directory="$temporary/core-runtime"
  [[ "$reference" == covemeet-core:generation-test ]] || return 1
  [[ -z "$(git ls-files --others --exclude-standard -- .dockerignore Dockerfile package.json package-lock.json apps/api packages)" ]] || return 1
  [[ "$(git ls-files -z -- .dockerignore Dockerfile package.json package-lock.json apps/api packages | xargs -0 sha256sum | sha256sum | cut -d ' ' -f1)" == b3055a70f3a33e13c21b2854dc575c2ebca5f0110172854229b28ad6c35d709f ]] || return 1
  [[ "$(docker image inspect --format '{{.Architecture}}|{{.Config.User}}|{{json .Config.Cmd}}|{{json .Config.Entrypoint}}' "$image")" == 'amd64|node|["node","apps/api/dist/index.js"]|null' ]] || return 1
  mkdir -p "$directory"
  container=$(docker create "$image") || return 1
  for file in /usr/local/bin/node /lib/ld-musl-x86_64.so.1 /usr/lib/libstdc++.so.6 \
      /usr/lib/libgcc_s.so.1; do
    docker cp -L "$container:$file" "$directory/${file##*/}" || result=1
  done
  if [[ $result -eq 0 ]]; then
    (cd "$directory" && printf '%s\n' \
      '4b59b8e3f3fc8e01b0ae306bc62a5e1ab33f5dd3b37e48de6af0da6a75b7d5aa  node' \
      'cc3e02006173e4d7c11c5d37deded8749cfe7786f71a70a5c87fa6f509714647  ld-musl-x86_64.so.1' \
      '7b0bcdd718be1b74e7fe64873eb46798a0020cac52f216e9be95a0aea4d47145  libstdc++.so.6' \
      '5ea51dd885b6fc691eccc569d0bda739204204f6161e97075b26dc9c050d1ca1  libgcc_s.so.1' \
      | sha256sum --check --strict --status) || result=1
  fi
  docker rm "$container" >/dev/null || result=1
  return "$result"
}

# Only fixed predicate names, digests, counts and tool exit codes reach this file.
gate_equal() {
  local passed=false
  [[ "$2" == "$3" ]] && passed=true
  printf '%s\t%s\t%s\t%s\n' "$1" "$2" "$3" "$passed" >> "$4" || return 1
  [[ "$passed" == true ]]
}

phone_vex_ready() {
  local kind=$1 reference=$2 image=$3 expected_source expected_config files modules='' count=0
  local directory="$temporary/$kind-runtime" diagnostics="$output/$kind.vex-gate.tsv"
  local container='' result=0 hash path name actual code copied modules_copied=1 executable_copied=1
  printf 'predicate\texpected\tactual\tpassed\n' > "$diagnostics"
  code=0
  rm -f -- "$output/$kind.packages.tsv" "$output/$kind.module-names.txt" "$output/$kind.module-sha256.txt" \
    "$output/$kind.asterisk.imports.txt" "$output/$kind.asterisk.dependencies.txt" \
    "$output/$kind.func_version.so.imports.txt" "$output/$kind.func_version.so.dependencies.txt" || code=$?
  gate_equal previous-evidence-remove-exit 0 "$code" "$diagnostics" || return 1
  case "$kind" in
    sip)
      gate_equal reference covemeet-sip:local "$reference" "$diagnostics" || return 1
      set -- .dockerignore infra/sip.Dockerfile infra/sip/entrypoint.sh infra/compose.sip-test.yaml
      expected_source=bca973354f107a44166736cce855c63c98a67d3a27a74433391ad21839468a8e
      expected_config='amd64||["/bin/sh","/usr/local/bin/covemeet-sip-entrypoint"]|null'
      files='08c03ac65838e1d34b826922ce543e89575667b63d7093e9a74ba456dfa3b43c /usr/bin/livekit-sip
a90205500fbd60bed950af82c7d798853365898b863efd132fa6259bf1e14a86 /usr/local/bin/covemeet-sip-entrypoint
c66a84daaeb6dc9e981282f22685037ba36914860f749c45dff6ab4273f4ffde /usr/lib/x86_64-linux-gnu/libc.so.6
6c13931760210e8b391b63a337dfe4071346c4ad6e3827694edb7b6989bb16dd /usr/lib/x86_64-linux-gnu/libz.so.1
972bb2a18b71140dab0240f8a1f68ab3fb1d56bcd4c4f824a91b70888faf5a00 /usr/lib/x86_64-linux-gnu/libstdc++.so.6
3a1d053113aa86882196c6d649222261e2e12cb5bc279a434952124cc4fcff20 /usr/lib/x86_64-linux-gnu/libssl.so.3
95b6c56e628dbd98abd9b4a3c1b1e9784352d9209a05d29eb31e11aeb20178ab /usr/lib/x86_64-linux-gnu/libcrypto.so.3
92e9b4167f9bbc237ca8f5526d82ee99ec9f8dbd0270ef1dd0ab24e2217f48e3 /usr/lib/x86_64-linux-gnu/libpcre2-8.so.0
317d80bf5d592f98a71e14d2330591d6a339f631f37c5977835af748a1f26715 /usr/lib/x86_64-linux-gnu/libsqlite3.so.0
b835b38e336b2b7e3558d7ce5bfb4e092c1a06f2cc6026458c47d54bc77d93ff /var/lib/dpkg/status'
      ;;
    asterisk)
      gate_equal reference covemeet-asterisk:local "$reference" "$diagnostics" || return 1
      set -- .dockerignore infra/asterisk.Dockerfile infra/asterisk infra/compose.sip-test.yaml
      expected_source=1b11f2e396955268905b864010a090ce85fd97475c6b55ec884a3c94f47c4c8c
      expected_config='amd64|10001:10001|["/usr/sbin/asterisk","-f","-n","-C","/etc/asterisk/asterisk.conf"]|null'
      files='691341bf6ce7819a31dfb69c140787864c85297512b82c897852efb1902ce4f1 /usr/lib/libasteriskssl.so.1
ff6aca23eb116acbec553bdb10d1dd2e0da7a3a0737a04da1d409ee19bcda135 /usr/lib/libasteriskpj.so.2
c66a84daaeb6dc9e981282f22685037ba36914860f749c45dff6ab4273f4ffde /usr/lib/x86_64-linux-gnu/libc.so.6
972bb2a18b71140dab0240f8a1f68ab3fb1d56bcd4c4f824a91b70888faf5a00 /usr/lib/x86_64-linux-gnu/libstdc++.so.6
6c13931760210e8b391b63a337dfe4071346c4ad6e3827694edb7b6989bb16dd /usr/lib/x86_64-linux-gnu/libz.so.1
621fb67b4f6f9acc78c7777d1937ce6baf7104be4a7726b28321c5c6f6e05c3a /usr/local/lib/libxml2.so.16
4cde661dc336a1a835e605532086c629f6279a312374c91795215b8489ad4bcf /usr/lib/x86_64-linux-gnu/libedit.so.2
7f7c057d4a04af01365ebf056a59521499ab4454783c4f7b74bce9f53b80b471 /usr/lib/x86_64-linux-gnu/libncurses.so.6
317d80bf5d592f98a71e14d2330591d6a339f631f37c5977835af748a1f26715 /usr/lib/x86_64-linux-gnu/libsqlite3.so.0
c66e850bbc980ba1c7d5060b722cca470f435cb2c5a0dae5085de2e014922c8a /var/lib/dpkg/status'
      # Upstream embeds the build date, host and kernel in asterisk and
      # func_version.so. The other 303 modules retain exact reviewed hashes.
      modules=c1a9709315cefaac8fed1deade32ab98dd11c3fc4938571108db5c4fe972027e
      ;;
    *) return 1 ;;
  esac
  code=0
  actual=$(git ls-files --others --exclude-standard -- "$@" 2>/dev/null) || code=$?
  gate_equal source-list-exit 0 "$code" "$diagnostics" || return 1
  if [[ -n "$actual" ]]; then actual=present; else actual=absent; fi
  gate_equal untracked-source absent "$actual" "$diagnostics" || return 1
  code=0
  actual=$(git ls-files -z -- "$@" | xargs -0 sha256sum | sha256sum | cut -d ' ' -f1) || code=$?
  gate_equal source-digest-exit 0 "$code" "$diagnostics" || return 1
  gate_equal source-sha256 "$expected_source" "$actual" "$diagnostics" || return 1
  code=0
  actual=$(docker image inspect --format '{{.Architecture}}|{{.Config.User}}|{{json .Config.Entrypoint}}|{{json .Config.Cmd}}' "$image" 2>/dev/null) || code=$?
  gate_equal image-inspect-exit 0 "$code" "$diagnostics" || return 1
  # Inspect output can contain caller-supplied command values; retain only digests.
  code=0
  hash=$(printf '%s' "$expected_config" | sha256sum | cut -d ' ' -f1) || code=$?
  gate_equal expected-config-hash-exit 0 "$code" "$diagnostics" || return 1
  code=0
  copied=$(printf '%s' "$actual" | sha256sum | cut -d ' ' -f1) || code=$?
  gate_equal actual-config-hash-exit 0 "$code" "$diagnostics" || return 1
  gate_equal launch-config-sha256 "$hash" "$copied" "$diagnostics" || return 1
  [[ "$actual" == "$expected_config" ]] || return 1
  code=0
  actual=$(docker image inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$image" 2>/dev/null |
    awk '/^(LANG|LANGUAGE|LC_[A-Z_]+|NLSPATH|LOCPATH|GCONV_PATH|PERL5LIB|PERL5OPT)=/ { found=1 } END { print found ? "present" : "absent" }') || code=$?
  gate_equal environment-inspect-exit 0 "$code" "$diagnostics" || return 1
  gate_equal locale-or-perl-overrides absent "$actual" "$diagnostics" || return 1
  mkdir -p "$directory"
  code=0
  container=$(docker create "$image" 2>/dev/null) || code=$?
  gate_equal container-create-exit 0 "$code" "$diagnostics" || return 1
  # Inspect the stopped image without executing programs from it. Reject a
  # failed export, an empty inventory, or a new Perl loader or SQLite shell.
  code=0
  actual=$(docker export "$container" 2>/dev/null | tar -tf - 2>/dev/null |
    awk '/(^|\/)var\/lib\/dpkg\/status$/ { inventory=1 }
         /(^|\/)(Module\/Load\.pm|sqlite3)$/ { found=1 }
         END { print !inventory ? "incomplete" : found ? "present" : "absent" }') || code=$?
  gate_equal filesystem-inventory-exit 0 "$code" "$diagnostics" || result=1
  gate_equal perl-loader-or-sqlite-shell absent "$actual" "$diagnostics" || result=1
  while read -r hash path; do
    name=${path##*/}
    code=0
    docker cp -L "$container:$path" "$directory/$name" 2>/dev/null || code=$?
    gate_equal "copy:$path" 0 "$code" "$diagnostics" || result=1
    if [[ "$code" -eq 0 ]]; then
      actual=$(sha256sum "$directory/$name" | cut -d ' ' -f1) || code=$?
      gate_equal "hash-exit:$path" 0 "$code" "$diagnostics" || result=1
      gate_equal "sha256:$path" "$hash" "$actual" "$diagnostics" || result=1
      if [[ "$name" == status ]]; then
        code=0
        awk '/^Package: / { package=$2 } /^Version: / { print package "\t" $2 }' "$directory/status" > "$output/$kind.packages.tsv" || code=$?
        gate_equal package-inventory-exit 0 "$code" "$diagnostics" || result=1
      fi
    fi
  done <<< "$files"
  if [[ -n "$modules" ]]; then
    docker cp -L "$container:/usr/sbin/asterisk" "$directory/asterisk" 2>/dev/null && executable_copied=0 || executable_copied=$?
    gate_equal copy:/usr/sbin/asterisk 0 "$executable_copied" "$diagnostics" || result=1
    docker cp -L "$container:/usr/lib/asterisk/modules" "$directory/modules" 2>/dev/null && modules_copied=0 || modules_copied=$?
    gate_equal copy:/usr/lib/asterisk/modules 0 "$modules_copied" "$diagnostics" || result=1
    if [[ "$modules_copied" -eq 0 ]]; then
      code=0
      count=$(find "$directory/modules" -maxdepth 1 -type f -name '*.so' | wc -l | tr -d ' ') || code=$?
      gate_equal module-count-exit 0 "$code" "$diagnostics" || result=1
      gate_equal module-count 304 "$count" "$diagnostics" || result=1
      code=0
      (cd "$directory/modules" && find . -maxdepth 1 -type f -name '*.so' -print | LC_ALL=C sort) > "$output/$kind.module-names.txt" || code=$?
      gate_equal module-name-list-exit 0 "$code" "$diagnostics" || result=1
      code=0
      actual=$(sha256sum < "$output/$kind.module-names.txt" | cut -d ' ' -f1) || code=$?
      gate_equal module-names-exit 0 "$code" "$diagnostics" || result=1
      gate_equal module-names-sha256 5a7d51791c588f57ffeb5199c1b7173a54c374f23cb45860d40ec6421cb4e347 "$actual" "$diagnostics" || result=1
      code=0
      (cd "$directory/modules" && find . -maxdepth 1 -type f -name '*.so' ! -name func_version.so -print0 | LC_ALL=C sort -z | xargs -0 sha256sum) > "$output/$kind.module-sha256.txt" || code=$?
      gate_equal module-hash-list-exit 0 "$code" "$diagnostics" || result=1
      code=0
      actual=$(sha256sum < "$output/$kind.module-sha256.txt" | cut -d ' ' -f1) || code=$?
      gate_equal module-binaries-exit 0 "$code" "$diagnostics" || result=1
      gate_equal module-binaries-sha256 "$modules" "$actual" "$diagnostics" || result=1
    fi
    for path in "$directory/asterisk" "$directory/modules/func_version.so"; do
      name=${path##*/}
      if [[ "$name" == asterisk && "$executable_copied" -ne 0 ]] || [[ "$name" == func_version.so && "$modules_copied" -ne 0 ]]; then continue; fi
      # These two files contain variable build strings. Keep their native
      # caller/dependency boundary pinned to the reviewed source instead.
      code=0
      readelf -h "$path" > "$directory/header" 2>/dev/null || code=$?
      gate_equal "readelf-header:$name" 0 "$code" "$diagnostics" || result=1
      code=0
      grep -q 'Machine:.*Advanced Micro Devices X86-64' "$directory/header" || code=$?
      gate_equal "amd64:$name" 0 "$code" "$diagnostics" || result=1
      code=0
      nm -D --undefined-only "$path" > "$output/$kind.$name.imports.txt" 2>/dev/null || code=$?
      gate_equal "nm:$name" 0 "$code" "$diagnostics" || result=1
      code=0
      actual=$(awk '{ name=$NF; sub(/@.*/, "", name); if (name ~ /^(catopen|gzwrite|gzprintf|gzvprintf|ns_printrr|ns_sprintrr|ns_sprintrrf|fp_nquery|strfmon|strfmon_l|acl_get_file|acl_set_file|acl_delete_def_file|acl_copy_file)$/) bad=1 } END { print bad ? "present" : "absent" }' "$output/$kind.$name.imports.txt") || code=$?
      gate_equal "import-check-exit:$name" 0 "$code" "$diagnostics" || result=1
      gate_equal "forbidden-imports:$name" absent "$actual" "$diagnostics" || result=1
      code=0
      readelf -d "$path" > "$output/$kind.$name.dependencies.txt" 2>/dev/null || code=$?
      gate_equal "readelf-dynamic:$name" 0 "$code" "$diagnostics" || result=1
      code=0
      grep -Eq 'NEEDED.*\[(libresolv|libacl)\.so' "$output/$kind.$name.dependencies.txt" || code=$?
      gate_equal "forbidden-dependencies:$name" 1 "$code" "$diagnostics" || result=1
    done
  fi
  code=0
  docker rm "$container" >/dev/null 2>&1 || code=$?
  gate_equal container-remove-exit 0 "$code" "$diagnostics" || result=1
  return "$result"
}

status=0
for target in "$@"; do
  name=${target%%=*}
  reference=${target#*=}
  [[ "$target" == *=* && "$name" =~ ^[a-z0-9-]+$ && "$reference" =~ ^[A-Za-z0-9./:_@-]+$ ]] || exit 1
  if ! image=$(docker image inspect --format '{{.Id}}' "$reference") || [[ ! "$image" =~ ^sha256:[0-9a-f]{64}$ ]]; then
    printf '{"reference":"%s","error":"image-unavailable"}\n' "$reference" > "$output/$name.image.json"
    status=1
    continue
  fi
  assessed=false
  if [[ "$name" == core ]]; then
    if ! core_runtime_ready "$reference" "$image"; then
      echo "core: runtime or source fingerprint changed; review is required" >&2
      status=1
    fi
  elif [[ "$name" == sip || "$name" == asterisk ]]; then
    if phone_vex_ready "$name" "$reference" "$image"; then
      assessed=true
    else
      echo "$name: reviewed image/source fingerprint changed; scan is unfiltered and review is required" >&2
      status=1
    fi
  fi
  result=0
  if [[ "$assessed" == true ]]; then
    "$temporary/grype" "docker:$image" --output json --fail-on high --vex "security/$name-image.vex.json" \
      > "$output/$name.grype.json" || result=$?
  else
    "$temporary/grype" "docker:$image" --output json --fail-on high \
      > "$output/$name.grype.json" || result=$?
  fi
  printf '{"reference":"%s","imageId":"%s","scannerExitCode":%s,"vexApplied":%s}\n' \
    "$reference" "$image" "$result" "$assessed" > "$output/$name.image.json"
  node - "$name" "$output/$name.grype.json" <<'NODE' || status=1
try {
  const report = JSON.parse(require("node:fs").readFileSync(process.argv[3], "utf8"));
  if (!Array.isArray(report.matches)) throw new Error("Invalid scan report");
  for (const { vulnerability: v, artifact: a } of report.matches)
    if (["High", "Critical"].includes(v.severity)) {
      process.exitCode = 1;
      console.log(JSON.stringify({ image: process.argv[2], id: v.id, severity: v.severity, artifact: { name: a.name, version: a.version }, fix: { versions: v.fix?.versions ?? [] } }));
    }
} catch { console.error(`${process.argv[2]}: scan report unavailable`); process.exitCode = 1; }
NODE
  if [[ $result -ne 0 ]]; then status=1; fi
done
exit "$status"
