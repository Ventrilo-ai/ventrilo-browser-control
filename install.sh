#!/usr/bin/env bash
set -euo pipefail

# Safe thin bootstrapper for Ventrilo Browser Control (macOS / Linux).
# Verifies Node.js >= 22 is installed (never downloads unverified installers or
# elevates privileges), validates package/version inputs, isolates npx from any
# untrusted .npmrc in the caller's working directory (while preserving user
# ~/.npmrc and NPM_CONFIG_REGISTRY mirrors), and invokes the pinned npm CLI
# package via npx.

VENTRILO_INSTALL_WORKDIR=""

cleanup() {
  if [ -n "${VENTRILO_INSTALL_WORKDIR:-}" ] && [ -d "${VENTRILO_INSTALL_WORKDIR}" ]; then
    rm -rf "${VENTRILO_INSTALL_WORKDIR}"
  fi
}

validate_inputs() {
  local version="$1"
  local package="$2"
  local LC_ALL=C

  local semver_re='^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-(0|[1-9][0-9]*|[0-9]*[a-zA-Z-][0-9a-zA-Z-]*)(\.(0|[1-9][0-9]*|[0-9]*[a-zA-Z-][0-9a-zA-Z-]*))*)?$'
  if [[ "$version" == *$'\n'* ]] || [[ "$version" == *$'\r'* ]] || [[ ! "$version" =~ $semver_re ]]; then
    echo "Invalid VENTRILO_VERSION: expected strict SemVer (e.g. 0.1.0)." >&2
    exit 1
  fi

  local pkg_re='^(@[a-z0-9][a-z0-9._-]*/)?[a-z0-9][a-z0-9._-]*$'
  if [[ "$package" == *$'\n'* ]] || [[ "$package" == *$'\r'* ]] || [ "${#package}" -gt 214 ] || [[ "$package" == *".."* ]] || [[ ! "$package" =~ $pkg_re ]]; then
    echo "Invalid VENTRILO_PACKAGE: expected a valid npm package name (e.g. @ventrilo-ai/browser-control)." >&2
    exit 1
  fi
}

resolve_relative_path() {
  local base_dir="$1"
  local raw_path="$2"
  if [ -z "$raw_path" ] || [[ "$raw_path" == /* ]]; then
    printf '%s' "$raw_path"
  elif [ "$base_dir" = "/" ]; then
    printf '/%s' "$raw_path"
  else
    printf '%s/%s' "${base_dir%/}" "$raw_path"
  fi
}

main() {
  local version="${VENTRILO_VERSION:-0.1.0}"
  local package="${VENTRILO_PACKAGE:-@ventrilo-ai/browser-control}"
  validate_inputs "$version" "$package"

  if ! command -v node >/dev/null 2>&1 || ! command -v npx >/dev/null 2>&1; then
    echo "Node.js >= 22.12.0 (with npx) is required to run Ventrilo Browser Control." >&2
    echo "Install Node.js LTS from https://nodejs.org/ or your package manager:" >&2
    echo "  macOS (Homebrew): brew install node" >&2
    echo "  Linux (nvm):      https://github.com/nvm-sh/nvm" >&2
    echo "Then re-run this script or run:" >&2
    echo "  npx -y -- ${package}@${version} setup" >&2
    exit 1
  fi

  local major minor
  major="$(node -p 'Number(process.versions.node.split(".")[0])')"
  minor="$(node -p 'Number(process.versions.node.split(".")[1])')"
  if [ "$major" -lt 22 ] || { [ "$major" -eq 22 ] && [ "$minor" -lt 12 ]; }; then
    echo "Node.js >= 22.12.0 is required (found $(node -v))." >&2
    echo "Upgrade Node.js from https://nodejs.org/ and re-run:" >&2
    echo "  npx -y -- ${package}@${version} setup" >&2
    exit 1
  fi

  local orig_pwd
  orig_pwd="$(pwd)"
  local resolved_args=()
  local stop_rewrite=0
  local expect_path=0
  local arg prefix val

  for arg in "$@"; do
    if [ "$expect_path" -eq 1 ]; then
      if [ "$arg" = "--" ]; then
        stop_rewrite=1
        resolved_args+=("$arg")
      elif [[ "$arg" == -* ]]; then
        resolved_args+=("$arg")
      else
        resolved_args+=("$(resolve_relative_path "$orig_pwd" "$arg")")
      fi
      expect_path=0
      continue
    fi
    if [ "$stop_rewrite" -eq 1 ]; then
      resolved_args+=("$arg")
      continue
    fi
    if [ "$arg" = "--" ]; then
      stop_rewrite=1
      resolved_args+=("$arg")
      continue
    fi
    if [ "$arg" = "--home" ] || [ "$arg" = "--extension-dir" ]; then
      resolved_args+=("$arg")
      expect_path=1
      continue
    fi
    case "$arg" in
      --home=*|--extension-dir=*)
        prefix="${arg%%=*}="
        val="${arg#*=}"
        resolved_args+=("${prefix}$(resolve_relative_path "$orig_pwd" "$val")")
        ;;
      *)
        resolved_args+=("$arg")
        ;;
    esac
  done

  trap cleanup EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  trap 'exit 129' HUP
  local tmp_base="${TMPDIR:-/tmp}"
  tmp_base="${tmp_base%/}"
  VENTRILO_INSTALL_WORKDIR="$(mktemp -d "${tmp_base}/ventrilo-install.XXXXXX")"
  VENTRILO_INSTALL_WORKDIR="$(cd "${VENTRILO_INSTALL_WORKDIR}" && pwd -P)"
  chmod 700 "${VENTRILO_INSTALL_WORKDIR}"
  printf '{}\n' > "${VENTRILO_INSTALL_WORKDIR}/package.json"
  : > "${VENTRILO_INSTALL_WORKDIR}/.npmrc"

  if [ "${#resolved_args[@]}" -gt 0 ]; then
    (cd "${VENTRILO_INSTALL_WORKDIR}" && npx -y -- "${package}@${version}" setup "${resolved_args[@]}")
  else
    (cd "${VENTRILO_INSTALL_WORKDIR}" && npx -y -- "${package}@${version}" setup)
  fi
}

main "$@"
