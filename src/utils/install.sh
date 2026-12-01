#!/usr/bin/env bash

set -euo pipefail

OWNER="XXanderWP"
REPO="TerminalUtils"
RELEASE_TAG="__RELEASE_TAG__"
DEFAULT_INSTALL_DIR="${HOME}/terminalutils"

if [[ -t 1 ]]; then
	C_RESET="\033[0m"
	C_BOLD="\033[1m"
	C_DIM="\033[2m"
	C_CYAN="\033[36m"
	C_GREEN="\033[32m"
	C_YELLOW="\033[33m"
	C_RED="\033[31m"
	C_CLR="\r\033[K"
else
	C_RESET=""
	C_BOLD=""
	C_DIM=""
	C_CYAN=""
	C_GREEN=""
	C_YELLOW=""
	C_RED=""
	C_CLR=""
fi

TOTAL_STEPS=6
CURRENT_STEP=0

print_banner() {
	printf "\n${C_CYAN}${C_BOLD}"
	printf "╔══════════════════════════════════════════════════════╗\n"
	printf "║                TerminalUtils Installer               ║\n"
	printf "╚══════════════════════════════════════════════════════╝\n"
	printf "${C_RESET}${C_DIM}Latest release setup for Linux/macOS${C_RESET}\n\n"
}

# Prints "[#####-----] 3/6" for the current step; drawn on the same line as the step message.
progress_bar() {
	local width=20
	local filled=$(( CURRENT_STEP * width / TOTAL_STEPS ))
	local bar="" i
	for (( i = 0; i < width; i++ )); do
		if (( i < filled )); then bar+="#"; else bar+="-"; fi
	done
	printf "${C_CYAN}[%s]${C_RESET} %d/%d" "$bar" "$CURRENT_STEP" "$TOTAL_STEPS"
}

step_done() {
	local message="$1"
	CURRENT_STEP=$((CURRENT_STEP + 1))
	printf "${C_CLR}%s ${C_GREEN}✓${C_RESET} %s\n" "$(progress_bar)" "$message"
}

# Reads a line from the terminal even when the script is piped into bash; falls back to the default.
ask() {
	local prompt="$1" default="$2" answer=""
	if [[ -t 0 ]]; then
		read -r -p "$prompt" answer || true
	elif ! { read -r -p "$prompt" answer < /dev/tty; } 2>/dev/null; then
		printf "%s${C_DIM}(no interactive input, using: %s)${C_RESET}\n" "$prompt" "$default" >&2
	fi
	printf "%s" "${answer:-$default}"
}

fail() {
	printf "\n${C_RED}${C_BOLD}Installation failed:${C_RESET} %s\n" "$1" >&2
	exit 1
}

spinner_run() {
	local message="$1"
	shift
	local log_file
	log_file=$(mktemp)

	"$@" >"$log_file" 2>&1 &
	local cmd_pid=$!
	local spin='|/-\'
	local i=0

	local bar
	bar=$(progress_bar)
	while kill -0 "$cmd_pid" 2>/dev/null; do
		i=$(( (i + 1) % 4 ))
		printf "${C_CLR}%s ${C_YELLOW}%s${C_RESET} %s…" "$bar" "${spin:$i:1}" "$message"
		sleep 0.1
	done

	wait "$cmd_pid" || {
		printf "${C_CLR}%s ${C_RED}✗${C_RESET} %s\n" "$bar" "$message"
		sed -n '1,20p' "$log_file" >&2
		rm -f "$log_file"
		return 1
	}

	# Leave the line for step_done (or the next spinner) to overwrite.
	[[ -n "$C_CLR" ]] || printf "\n"
	rm -f "$log_file"
}

need_cmd() {
	local cmd="$1"
	command -v "$cmd" >/dev/null 2>&1 || fail "Required command not found: ${cmd}"
}

json_extract() {
	local key="$1"
	local file="$2"
	sed -n "s/.*\"${key}\"[[:space:]]*:[[:space:]]*\"\([^\"]*\)\".*/\1/p" "$file" | head -n 1
}

find_asset_url() {
	local asset_name="$1"
	local file="$2"
	sed -n "s/.*\"browser_download_url\"[[:space:]]*:[[:space:]]*\"\([^\"]*\/${asset_name}\)\".*/\1/p" "$file" | head -n 1
}

normalize_path() {
	local input="$1"
	if [[ "$input" == ~* ]]; then
		input="${HOME}${input:1}"
	fi
	local dir
	dir=$(mkdir -p "$input" && cd "$input" && pwd)
	printf "%s" "$dir"
}

is_terminalutils_dir() {
	local dir="$1"
	[[ -d "$dir" ]] || return 1

	local required=("util" "upload" "new-version" "ssh-servers" "disk-usage" "util.ps1" "upload.ps1" "new-version.ps1" "ssh-servers.ps1" "disk-usage.ps1")
	local script
	for script in "${required[@]}"; do
		[[ -f "$dir/$script" ]] || return 1
	done

	return 0
}

find_existing_install_dir() {
	local entry
	IFS=':' read -r -a path_entries <<< "${PATH:-}"
	for entry in "${path_entries[@]}"; do
		[[ -n "$entry" ]] || continue
		if is_terminalutils_dir "$entry"; then
			normalize_path "$entry"
			return 0
		fi
	done

	return 1
}

append_path_block_sh() {
	local rc_file="$1"
	local install_dir="$2"

	[[ -f "$rc_file" ]] || touch "$rc_file"

	if grep -Fq '# >>> terminalutils path >>>' "$rc_file"; then
		return
	fi

	{
		printf "\n# >>> terminalutils path >>>\n"
		printf "export PATH=\"\$PATH:%s\"\n" "$install_dir"
		printf "# <<< terminalutils path <<<\n"
	} >> "$rc_file"
}

append_path_block_fish() {
	local install_dir="$1"
	local fish_rc="${HOME}/.config/fish/config.fish"

	mkdir -p "$(dirname "$fish_rc")"
	[[ -f "$fish_rc" ]] || touch "$fish_rc"

	if grep -Fq '# >>> terminalutils path >>>' "$fish_rc"; then
		return
	fi

	{
		printf "\n# >>> terminalutils path >>>\n"
		printf "if not contains -- \"%s\" \$PATH\n" "$install_dir"
		printf "    set -gx PATH \$PATH \"%s\"\n" "$install_dir"
		printf "end\n"
		printf "# <<< terminalutils path <<<\n"
	} >> "$fish_rc"
}

configure_path() {
	local install_dir="$1"
	local shell_name
	shell_name=$(basename "${SHELL:-}")

	local rc_files=("${HOME}/.profile")
	if [[ "$shell_name" == "bash" ]]; then
		rc_files+=("${HOME}/.bashrc" "${HOME}/.bash_profile")
	fi
	if [[ "$shell_name" == "zsh" ]]; then
		rc_files+=("${HOME}/.zshrc" "${HOME}/.zprofile")
	fi

	if [[ -f "${HOME}/.bashrc" ]]; then rc_files+=("${HOME}/.bashrc"); fi
	if [[ -f "${HOME}/.bash_profile" ]]; then rc_files+=("${HOME}/.bash_profile"); fi
	if [[ -f "${HOME}/.zshrc" ]]; then rc_files+=("${HOME}/.zshrc"); fi
	if [[ -f "${HOME}/.zprofile" ]]; then rc_files+=("${HOME}/.zprofile"); fi
	if [[ -f "${HOME}/.kshrc" ]]; then rc_files+=("${HOME}/.kshrc"); fi
	if [[ -f "${HOME}/.mkshrc" ]]; then rc_files+=("${HOME}/.mkshrc"); fi

	local unique_files=()
	local seen
	for seen in "${rc_files[@]}"; do
		local is_new=1
		local existing
		# Bash 3.2 treats empty arrays as unset under set -u.
		for existing in ${unique_files[@]+"${unique_files[@]}"}; do
			if [[ "$existing" == "$seen" ]]; then
				is_new=0
				break
			fi
		done
		if [[ "$is_new" -eq 1 ]]; then
			unique_files+=("$seen")
		fi
	done

	local rc
	for rc in "${unique_files[@]}"; do
		append_path_block_sh "$rc" "$install_dir"
	done

	if command -v fish >/dev/null 2>&1 || [[ -d "${HOME}/.config/fish" ]]; then
		append_path_block_fish "$install_dir"
	fi

	export PATH="$PATH:$install_dir"
}

main() {
	print_banner

	need_cmd curl
	need_cmd awk
	need_cmd unzip
	need_cmd npm

	local api_url="https://api.github.com/repos/${OWNER}/${REPO}/releases/latest"
	if [[ "$RELEASE_TAG" != "__RELEASE_TAG__" ]]; then
		api_url="https://api.github.com/repos/${OWNER}/${REPO}/releases/tags/${RELEASE_TAG}"
	fi
	local tmp_root
	tmp_root=$(mktemp -d)
	local release_json="${tmp_root}/release.json"
	local main_zip_path="${tmp_root}/main.zip"
	local extract_dir="${tmp_root}/extract"

	trap 'rm -rf "${tmp_root:-}"' EXIT

	spinner_run "Requesting latest release metadata" curl -fsSL "$api_url" -o "$release_json" || fail "Could not fetch latest release metadata."
	step_done "Latest release metadata loaded"

	local tag_name
	tag_name=$(json_extract "tag_name" "$release_json")

	local main_zip_url
	main_zip_url=$(find_asset_url "main.zip" "$release_json")
	[[ -n "$main_zip_url" ]] || fail "Release asset main.zip not found."

	printf "${C_CYAN}${C_BOLD}Latest release:${C_RESET} %s\n\n" "${tag_name:-unknown}"

	local user_dir=""
	local existing_dir=""
	if existing_dir=$(find_existing_install_dir); then
		local current_version="unknown"
		[[ -f "$existing_dir/VERSION" ]] && current_version="v$(tr -d '[:space:]' < "$existing_dir/VERSION")"
		printf "${C_YELLOW}${C_BOLD}TerminalUtils is already installed.${C_RESET}\n"
		printf "  Installed: ${C_BOLD}%s${C_RESET} in %s\n" "$current_version" "$existing_dir"
		printf "  Available: ${C_BOLD}%s${C_RESET}\n\n" "${tag_name:-unknown}"
		printf "What do you want to do?\n"
		printf "  ${C_BOLD}1${C_RESET}) Update the existing installation ${C_DIM}(default)${C_RESET}\n"
		printf "  ${C_BOLD}2${C_RESET}) Install into another directory\n"
		printf "  ${C_BOLD}3${C_RESET}) Cancel\n"

		local choice
		while true; do
			choice=$(ask "Choose [1-3]: " "1")
			case "$choice" in
				1) user_dir="$existing_dir"; break ;;
				2) break ;;
				3) printf "Canceled, nothing was changed.\n"; exit 0 ;;
				*) printf "${C_RED}Please enter 1, 2 or 3.${C_RESET}\n" ;;
			esac
		done
		printf "\n"
	fi

	if [[ -z "${user_dir:-}" ]]; then
		printf "Installation directory ${C_DIM}(press Enter for %s)${C_RESET}\n" "$DEFAULT_INSTALL_DIR"
		user_dir=$(ask "Path: " "$DEFAULT_INSTALL_DIR")
		printf "\n"
	fi

	local install_dir
	install_dir=$(normalize_path "$user_dir")
	step_done "Installation directory prepared: ${install_dir}"

	spinner_run "Downloading main.zip" curl -fsSL "$main_zip_url" -o "$main_zip_path" || fail "Could not download main.zip."
	step_done "Release archive downloaded"

	spinner_run "Extracting archive and copying files" bash -c '
		archive="$1"
		tmp_extract="$2"
		dst="$3"
		set -euo pipefail
		rm -rf "$tmp_extract"
		mkdir -p "$tmp_extract"
		unzip -oq "$archive" -d "$tmp_extract"
		shopt -s dotglob nullglob
		for item in "$tmp_extract"/*; do
			name="$(basename "$item")"
			rm -rf "$dst/$name"
			cp -Rf "$item" "$dst/$name"
		done
	' _ "$main_zip_path" "$extract_dir" "$install_dir" || fail "Archive extraction failed."
	step_done "Archive extracted and files copied"

	spinner_run "Installing operating system credential store binding" npm install --prefix "$install_dir" --no-save --package-lock=false "@napi-rs/keyring@2.1.0" || fail "Could not install the credential store binding."

	find "$install_dir" -maxdepth 1 -type f -name 'install*' -delete || true
	chmod +x "$install_dir"/*.sh "$install_dir"/util "$install_dir"/upload "$install_dir"/new-version "$install_dir"/ssh-servers "$install_dir"/ssh-port-forward "$install_dir"/disk-usage "$install_dir"/ports "$install_dir"/unlock "$install_dir"/migrate 2>/dev/null || true
	step_done "Files installed and install* scripts removed"

	configure_path "$install_dir" || fail "Could not configure PATH."
	step_done "PATH configuration complete"

	printf "\n${C_GREEN}${C_BOLD}TerminalUtils installed successfully.${C_RESET}\n"
	printf "Use command: ${C_BOLD}util${C_RESET}\n"
	printf "${C_DIM}If command is not found immediately, restart your terminal window.${C_RESET}\n\n"
}

main "$@"
