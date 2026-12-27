#!/usr/bin/env bash
# 多用户记账服务 · 一键部署 / 升级脚本（Ubuntu 24.04 / Debian 12，需 root）
#
# 用法：
#   sudo bash install.sh 你的域名        # 例：sudo bash install.sh jizhang.example.com
#
# 第一次运行：装依赖（caddy）→ 建系统账号 jizhang → 拷代码到 /opt/jizhang
#   → 注册并启动 systemd 服务（127.0.0.1:8787）→ 配 Caddy 自动 HTTPS。
# 以后升级：在仓库里 git pull 后再跑同一条命令即可；/var/lib/jizhang 里的
#   数据库和备份不会被覆盖（代码在 /opt/jizhang，数据在别处）。
#
# 说明：数据默认保存在 /var/lib/jizhang（jizhang.db + backups/，每 6 小时自动备份一份，保留 14 份）。
# 环境变量 SKIP_CADDY=1 可跳过 Caddy（只在本机 8787 自测用，此时不能 HTTPS 访问）。
set -euo pipefail

DOMAIN="${1:-}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SRC="$(dirname "$HERE")"                 # jizhang/server/
APP_DIR=/opt/jizhang
DATA_DIR=/var/lib/jizhang
SERVICE_USER=jizhang
SKIP_CADDY="${SKIP_CADDY:-0}"

say() { printf '\033[1;32m==>\033[0m %s\n' "$*"; }
die() { printf '\033[1;31m错误：\033[0m%s\n' "$*" >&2; exit 1; }

[[ $EUID -eq 0 ]] || die "请用 root 运行：sudo bash install.sh 你的域名"
[[ -f "$SRC/app.py" && -d "$SRC/public" ]] || die "找不到 $SRC/app.py 或 public/，请在仓库的 server/deploy 目录下运行本脚本"
[[ -d /run/systemd/system ]] || die "这台机器没有 systemd（像是容器），请在正常的云服务器上运行"
[[ -f "$SRC/public/index.html" ]] || die "缺少前端 $SRC/public/index.html，请先在本地运行 python3 server/build/build_multi.py 并提交"

if [[ "$SKIP_CADDY" != "1" ]]; then
  [[ -n "$DOMAIN" ]] || die "请传入域名：sudo bash install.sh 你的域名（例如 jizhang.example.com）"
  [[ "$DOMAIN" =~ ^[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)+$ ]] || die "域名格式看起来不对：$DOMAIN"
fi

say "1/7 安装系统依赖"
export DEBIAN_FRONTEND=noninteractive
apt-get update -y >/dev/null
apt-get install -y --no-install-recommends python3 ca-certificates curl gnupg debian-keyring debian-archive-keyring apt-transport-https >/dev/null
python3 - <<'PY'
import sys
assert sys.version_info >= (3, 8), '需要 Python 3.8 及以上'
PY

if [[ "$SKIP_CADDY" != "1" ]] && ! command -v caddy >/dev/null 2>&1; then
  say "2/7 安装 Caddy（自动 HTTPS）"
  rm -f /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' \
    | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' \
    > /etc/apt/sources.list.d/caddy-stable.list
  chmod o+r /usr/share/keyrings/caddy-stable-archive-keyring.gpg /etc/apt/sources.list.d/caddy-stable.list
  apt-get update -y >/dev/null
  apt-get install -y --no-install-recommends caddy >/dev/null
else
  say "2/7 跳过 Caddy 安装（已存在或 SKIP_CADDY=1）"
fi

say "3/7 创建运行账号 $SERVICE_USER 与数据目录 $DATA_DIR"
if ! id -u "$SERVICE_USER" >/dev/null 2>&1; then
  useradd --system --home-dir "$DATA_DIR" --shell /usr/sbin/nologin --no-create-home "$SERVICE_USER"
fi
install -d -m 700 -o "$SERVICE_USER" -g "$SERVICE_USER" "$DATA_DIR"
install -d -m 700 -o "$SERVICE_USER" -g "$SERVICE_USER" "$DATA_DIR/backups"
chown -R "$SERVICE_USER:$SERVICE_USER" "$DATA_DIR"

say "4/7 安装程序到 $APP_DIR"
install -d -m 755 "$APP_DIR" "$APP_DIR/public"
install -m 644 "$SRC/app.py" "$APP_DIR/app.py"
for f in "$SRC"/public/*; do
  [[ -f "$f" ]] || continue
  install -m 644 "$f" "$APP_DIR/public/$(basename "$f")"
done

say "5/7 注册并启动 systemd 服务（127.0.0.1:8787）"
install -m 644 "$HERE/jizhang.service" /etc/systemd/system/jizhang.service
systemctl daemon-reload
systemctl enable jizhang >/dev/null
systemctl restart jizhang

healthy=0
for _ in $(seq 1 40); do
  if curl -fsS http://127.0.0.1:8787/manifest.json >/dev/null 2>&1; then healthy=1; break; fi
  sleep 0.5
done
if [[ "$healthy" != "1" ]]; then
  echo "服务没有正常起来，最近日志：" >&2
  journalctl -u jizhang -n 40 --no-pager >&2 || true
  die "jizhang 服务启动失败"
fi
curl -fsS http://127.0.0.1:8787/manifest.json | grep -q '"name"' || die "8787 端口返回内容不对"

if [[ "$SKIP_CADDY" != "1" ]]; then
  say "6/7 配置 Caddy 反向代理 + 自动 HTTPS（域名 $DOMAIN）"
  if [[ -f /etc/caddy/Caddyfile && ! -f /etc/caddy/Caddyfile.jizhang-bak ]]; then
    cp /etc/caddy/Caddyfile /etc/caddy/Caddyfile.jizhang-bak
  fi
  sed "s/jizhang\.example\.com/${DOMAIN}/g" "$HERE/Caddyfile" > /etc/caddy/Caddyfile
  caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile >/dev/null 2>&1 \
    || die "Caddyfile 校验失败，请查看 /etc/caddy/Caddyfile"
  systemctl enable caddy >/dev/null 2>&1 || true
  systemctl reload caddy 2>/dev/null || systemctl restart caddy
  if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -q "Status: active"; then
    ufw allow 80/tcp >/dev/null 2>&1 || true
    ufw allow 443/tcp >/dev/null 2>&1 || true
  fi
  say "7/7 完成（证书首次申请需要几秒到半分钟）"
else
  say "6/7 跳过 Caddy（SKIP_CADDY=1）"
  say "7/7 完成"
fi

echo
echo "部署完成 ✅"
if [[ "$SKIP_CADDY" != "1" ]]; then
  echo "  访问地址：  https://$DOMAIN"
else
  echo "  本机地址：  http://127.0.0.1:8787 （仅本机可访问，未配 HTTPS）"
fi
echo "  数据目录：  $DATA_DIR  （jizhang.db 数据库；backups/ 自动备份，每 6 小时一份，保留 14 份）"
echo "  查看状态：  systemctl status jizhang"
echo "  查看日志：  journalctl -u jizhang -n 50 --no-pager"
echo "  升级代码：  在仓库里 git pull 后重新运行本脚本（数据不会动）"
echo
echo "提示：如果浏览器打不开 https://$DOMAIN ，先确认域名的 A 记录已指向这台服务器的公网 IP，"
echo "      并确认云厂商安全组放行了 80 和 443 端口。"
