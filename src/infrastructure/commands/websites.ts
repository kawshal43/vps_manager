import { posix } from 'node:path'
import { quotePosix as q } from '../../domain/filesystem/policy'
import {
  endpointSchema,
  routePathSchema,
  serviceName,
  websiteDomain,
  websitePath,
  type Elevation,
  type WebsiteInput,
} from '../../domain/websites/types'
import { AppError } from '../../domain/errors/app-error'
import { safeGitUrl } from '../../domain/websites/policy'

export const docker = (elevation: Elevation) =>
  elevation === 'sudo' ? 'sudo -n -- /usr/bin/docker' : 'docker'
export const nginxBin = (elevation: Elevation) =>
  elevation === 'sudo' ? 'sudo -n -- /usr/sbin/nginx' : 'nginx'
export const systemctlBin = (elevation: Elevation) =>
  elevation === 'sudo' ? 'sudo -n -- /usr/bin/systemctl' : 'systemctl'

function assertManagedNginxPath(path: string, dir: 'sites-available' | 'sites-enabled'): string {
  const clean = websitePath.parse(path)
  const expectedPrefix = `/etc/nginx/${dir}/vps-manager-`
  if (
    !clean.startsWith(expectedPrefix) ||
    !clean.endsWith('.conf') ||
    posix.dirname(clean) !== `/etc/nginx/${dir}`
  )
    throw new AppError(
      'PERMISSION_DENIED',
      'Nginx configuration edits are restricted to VPS Manager site files.',
    )
  return clean
}

export function composeBase(config: WebsiteInput, elevation: Elevation, override?: string): string {
  if (!config.compose) throw new AppError('INVALID_REQUEST', 'Compose mapping is missing.')
  const c = config.compose
  return (
    `LC_ALL=C ${docker(elevation)} compose --project-name ${q(c.project)} --project-directory ${q(config.projectPath)}` +
    (c.envFile ? ` --env-file ${q(c.envFile)}` : '') +
    c.files.map((f) => ` -f ${q(posix.join(config.projectPath, f))}`).join('') +
    (override ? ` -f ${q(override)}` : '')
  )
}
export function composeAction(
  config: WebsiteInput,
  elevation: Elevation,
  action:
    'config' | 'build' | 'activate' | 'logs' | 'restart' | 'first-publish-up' | 'remove-services',
  override?: string,
  selectedServices?: string[],
): string {
  const base = composeBase(config, elevation, override)
  const targetServices = (
    selectedServices?.length ? selectedServices : config.compose!.services
  ).map((v) => q(serviceName.parse(v)))
  const services = targetServices.join(' ')
  switch (action) {
    case 'config':
      return `${base} config --format json`
    case 'build':
      return `${base} --progress plain build ${services}`
    case 'activate':
      return `${base} up -d --no-deps --no-build --pull never ${services}`
    case 'first-publish-up':
      return `${base} up -d --no-build --pull never ${services}`
    case 'remove-services':
      return `${base} rm -f -s ${services}`
    case 'logs':
      return `${base} logs --no-color --tail 150 ${services}`
    case 'restart':
      return `${base} restart --no-deps ${services}`
  }
}
export const discoveryFailurePrefix = 'VPS_MANAGER_DISCOVERY_FAILURE='

// Report a fixed reason while keeping config fragments and raw daemon errors in the remote shell.
const discoveryFailure = `case "$output" in
  *[Pp]ermission\\ denied*|*password\\ is\\ required*|*not\\ in\\ the\\ sudoers*|*not\\ allowed\\ to\\ execute*|*terminal\\ is\\ required*) reason=denied;;
  *[Cc]annot\\ connect*|*[Cc]onnection\\ refused*|*[Ee]rror\\ during\\ connect*) reason=unreachable;;
  *) reason=failed;;
esac; printf '%s%s\\n' '${discoveryFailurePrefix}' "$reason"; exit 0;`

// Project metadata only: never request Config.Env, command arguments or arbitrary labels.
export function containerDiscoveryCommand(elevation: Elevation): string {
  const format =
    '{"id":{{json .Id}},"image":{{json .Image}},"name":{{json .Name}},"state":{{json .State.Status}},"health":{{if (and .State (index .State "Health"))}}{{json .State.Health.Status}}{{else}}null{{end}},"project":{{json (index .Config.Labels "com.docker.compose.project")}},"service":{{json (index .Config.Labels "com.docker.compose.service")}},"directory":{{json (index .Config.Labels "com.docker.compose.project.working_dir")}},"files":{{json (index .Config.Labels "com.docker.compose.project.config_files")}},"envFile":{{json (index .Config.Labels "com.docker.compose.project.environment_file")}},"ports":{{json .NetworkSettings.Ports}},"mounts":{{json .Mounts}}}'
  const available =
    elevation === 'sudo' ? 'test -x /usr/bin/docker' : 'command -v docker >/dev/null'
  return [
    `${available} || { printf '%s\\n' '${discoveryFailurePrefix}missing'; exit 0; }`,
    `output=$(LC_ALL=C ${docker(elevation)} ps -aq --no-trunc 2>&1) || { ${discoveryFailure} }`,
    'set -f; set -- $output; [ "$#" -gt 0 ] || exit 0',
    `[ "$#" -le 500 ] || { printf '%s\\n' '${discoveryFailurePrefix}limited'; exit 0; }`,
    `output=$(LC_ALL=C ${docker(elevation)} inspect --type container --format ${q(format)} -- "$@" 2>&1) || { ${discoveryFailure} }`,
    `printf '%s\\n' "$output"`,
  ].join('\n')
}
export function healthCommand(url: string, localOrigin = false): string {
  const target = new URL(endpointSchema.parse(url))
  const port = target.port || (target.protocol === 'https:' ? '443' : '80')
  const resolve = localOrigin
    ? ` --noproxy '*' --resolve ${q(`${target.hostname}:${port}:127.0.0.1`)}`
    : ''
  return `curl${localOrigin ? ' --disable' : ''} --silent --show-error --connect-timeout 5 --max-time 15 --output /dev/null --write-out '%{http_code}'${resolve} --url ${q(url)}`
}
export function originProbeCommand(
  domain: string,
  port: number,
  route: string,
  scheme: 'http' | 'https' = 'http',
  followRedirects = false,
): string {
  const cleanDomain = websiteDomain.parse(domain)
  const cleanRoute = routePathSchema.parse(route)
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new AppError('INVALID_REQUEST', 'Invalid origin port.')
  const url = `${scheme}://${cleanDomain}${
    (scheme === 'http' && port === 80) || (scheme === 'https' && port === 443) ? '' : `:${port}`
  }${cleanRoute}`
  const resolveArg = `${cleanDomain}:${port}:127.0.0.1`
  const redirectFlag = followRedirects ? '--location --max-redirs 5' : ''
  return `tmp=$(mktemp) && trap 'rm -f "$tmp"' EXIT && meta=$(curl --silent --show-error ${redirectFlag} --connect-timeout 5 --max-time 15 --resolve ${q(resolveArg)} --output "$tmp" --write-out '%{http_code}\\t%{content_type}\\t%{redirect_url}\\t%{url_effective}' --url ${q(url)}) && sum=$(sha256sum "$tmp" | awk '{print $1}') && head=$(head -c 256 "$tmp" | tr '\\0\\r\\n' '   ') && printf '%s\\t%s\\t%s\\n' "$meta" "$sum" "$head"`
}
export function nginxTestCommand(elevation: Elevation): string {
  return `LC_ALL=C ${nginxBin(elevation)} -t 2>&1`
}
export function nginxDumpCommand(elevation: Elevation): string {
  const available = elevation === 'sudo' ? 'test -x /usr/sbin/nginx' : 'command -v nginx >/dev/null'
  return [
    `${available} || { printf '%s\\n' '${discoveryFailurePrefix}missing'; exit 0; }`,
    `output=$(LC_ALL=C ${nginxBin(elevation)} -T 2>&1) || { ${discoveryFailure} }`,
    `printf '%s\\n' "$output"`,
  ].join('\n')
}

export const localInterfaceAddressesCommand = `ip -o addr show scope global 2>/dev/null | awk '{ sub(/\\/.*/, "", $4); print $4 }'`
export function nginxReloadCommand(elevation: Elevation): string {
  return `LC_ALL=C ${systemctlBin(elevation)} --no-ask-password reload nginx.service`
}
export function nginxWriteConfigCommand(
  availablePath: string,
  content: string,
  elevation: Elevation,
): string {
  const safe = assertManagedNginxPath(availablePath, 'sites-available')
  const encoded = Buffer.from(content, 'utf8').toString('base64')
  const prefix = elevation === 'sudo' ? 'sudo -n -- ' : ''
  return `tmp=$(mktemp) && trap 'rm -f "$tmp"' EXIT && printf '%s' ${q(encoded)} | base64 -d > "$tmp" && ${prefix}/usr/bin/install -m 0644 -- "$tmp" ${q(safe)}`
}
export function nginxEnableSiteCommand(
  availablePath: string,
  enabledPath: string,
  elevation: Elevation,
): string {
  const src = assertManagedNginxPath(availablePath, 'sites-available')
  const dst = assertManagedNginxPath(enabledPath, 'sites-enabled')
  const prefix = elevation === 'sudo' ? 'sudo -n -- ' : ''
  return `${prefix}/bin/ln -sfn -- ${q(src)} ${q(dst)}`
}
export function nginxRemoveFileCommand(
  path: string,
  dir: 'sites-available' | 'sites-enabled',
  elevation: Elevation,
): string {
  const safe = assertManagedNginxPath(path, dir)
  const prefix = elevation === 'sudo' ? 'sudo -n -- ' : ''
  return `${prefix}/bin/rm -f -- ${q(safe)}`
}
export function nginxReadFileCommand(path: string, elevation: Elevation): string {
  const safe = websitePath.parse(path)
  if (!safe.startsWith('/etc/nginx/'))
    throw new AppError('PERMISSION_DENIED', 'Only Nginx configuration files may be read here.')
  const prefix = elevation === 'sudo' ? 'sudo -n -- ' : ''
  return `${prefix}/bin/cat -- ${q(safe)}`
}
export function certInspectCommand(certPath: string, elevation: Elevation): string {
  const safe = websitePath.parse(certPath)
  const prefix = elevation === 'sudo' ? 'sudo -n -- ' : ''
  return `LC_ALL=C ${prefix}/usr/bin/openssl x509 -in ${q(safe)} -noout -subject -issuer -enddate -ext subjectAltName`
}
export function certbotIssueCommand(
  domain: string,
  aliases: string[],
  webroot: string,
  email: string | undefined,
  elevation: Elevation,
): string {
  const allDomains = [domain, ...aliases].map((d) => `-d ${q(websiteDomain.parse(d))}`).join(' ')
  const safeWebroot = websitePath.parse(webroot)
  const emailArg = email ? `--email ${q(email)}` : '--register-unsafely-without-email'
  const prefix = elevation === 'sudo' ? 'sudo -n -- ' : ''
  return `LC_ALL=C ${prefix}/usr/bin/certbot certonly --webroot --webroot-path ${q(safeWebroot)} --non-interactive --agree-tos --keep-until-expiring ${emailArg} ${allDomains}`
}
export function serverInspectEnvironmentCommand(elevation: Elevation): string {
  const sudoCheck =
    elevation === 'sudo'
      ? 'sudo -n -- /usr/sbin/nginx -t >/dev/null 2>&1'
      : 'nginx -t >/dev/null 2>&1'
  const writeCheck =
    elevation === 'sudo'
      ? 'sudo -n -- /usr/bin/test -w /etc/nginx/sites-available'
      : 'test -w /etc/nginx/sites-available'
  return [
    'printf "IPV4=%s\\n" "$(ip -4 -o addr show scope global 2>/dev/null | awk \'{print $4}\' | cut -d/ -f1 | paste -sd, -)"',
    'printf "IPV6=%s\\n" "$(ip -6 -o addr show scope global 2>/dev/null | awk \'{print $4}\' | cut -d/ -f1 | paste -sd, -)"',
    'command -v nginx >/dev/null 2>&1 && echo "NGINX=1" || echo "NGINX=0"',
    `${sudoCheck} && echo "NGINX_OK=1" || echo "NGINX_OK=0"`,
    `${writeCheck} && echo "NGINX_WRITE=1" || echo "NGINX_WRITE=0"`,
    'command -v certbot >/dev/null 2>&1 && echo "CERTBOT=1" || echo "CERTBOT=0"',
    'printf "PORTS=%s\\n" "$(ss -lntH 2>/dev/null | awk \'{print $4}\' | sed \'s/.*://\' | sort -nu | paste -sd, -)"',
  ].join('; ')
}
export function diskAndInodeCommand(path: string): string {
  const safe = websitePath.parse(path)
  return `printf "BYTES=%s\\nINODES=%s\\n" "$(df -B1 --output=avail -- ${q(safe)} | tail -n 1 | tr -d ' ')" "$(df -i --output=iavail -- ${q(safe)} | tail -n 1 | tr -d ' ')"`
}
export function dockerStorageCommand(elevation: Elevation): string {
  return `root=$(LC_ALL=C ${docker(elevation)} info --format '{{.DockerRootDir}}' 2>/dev/null) && [ -n "$root" ] && df -B1 --output=avail -- "$root" | tail -n 1 | tr -d ' '`
}
export function ensureManagedReleaseRootCommand(
  baseDir: string,
  username: string,
  elevation: Elevation,
): string {
  const safe = websitePath.parse(baseDir)
  if (!safe.startsWith('/var/www/vps-manager'))
    throw new AppError(
      'PERMISSION_DENIED',
      'Managed release root creation is restricted to /var/www/vps-manager.',
    )
  if (!/^[a-zA-Z0-9_][a-zA-Z0-9_.@-]*$/.test(username))
    throw new AppError('INVALID_REQUEST', 'Invalid Linux username.')
  const prefix = elevation === 'sudo' ? 'sudo -n -- ' : ''
  return `${prefix}/usr/bin/install -d -m 0755 -o ${q(username)} -- ${q(safe)}`
}
export function checkTraversalCommand(path: string): string {
  const safe = websitePath.parse(path)
  return `p=${q(safe)}; while [ "$p" != "/" ]; do stat -c '%a %n' "$p" 2>/dev/null || true; p=$(dirname "$p"); done`
}
export function gitCloneCommand(url: string, revision: string, destination: string): string {
  safeGitUrl(url)
  if (!/^[a-fA-F0-9]{40}$/.test(revision))
    throw new AppError('INVALID_REQUEST', 'Select an exact 40-character commit SHA.')
  return `GIT_TERMINAL_PROMPT=0 GIT_SSH_COMMAND='ssh -oBatchMode=yes -oStrictHostKeyChecking=yes' git clone --no-checkout --filter=blob:none -- ${q(url)} ${q(destination)} && git -C ${q(destination)} -c core.hooksPath=/dev/null checkout --detach ${q(revision)} && git -C ${q(destination)} rev-parse HEAD`
}
