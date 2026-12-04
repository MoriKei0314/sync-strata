# B.A.N.T.O.H. ホスト型 Gateway イメージ（母艦 PC なしで使うための配布形）
#
# ビルドコンテキストはリポジトリルート。docker-compose.yml から使うのが前提:
#   cd deploy/hosted && docker compose up -d --build
# 単体でビルドする場合:
#   docker build -f deploy/hosted/Dockerfile -t bantoh-gateway .

FROM node:22-bookworm-slim AS build
WORKDIR /repo
COPY . .
# 依存は純 JS のみ（node:sqlite 等の標準機能を使うためネイティブビルド不要）
RUN npm ci && npm run build

FROM node:22-bookworm-slim AS runtime
ENV NODE_ENV=production
WORKDIR /repo
COPY --from=build /repo /repo
# REA（Reverse Engineering Anything）: 静的解析用 MCP サーバーを固定版で同梱。
# Gateway は BANTOH_REA=1 のとき BANTOH_REA_BIN=/usr/local/bin/rea で起動する。
# NO_UPDATE_NOTIFIER=1 で npm レジストリへの定常アップデート確認を止める。
ENV NO_UPDATE_NOTIFIER=1
RUN npm install -g rea-agents@6.10.1
# 実行に不要な dev 依存（テスト・ビルドツール）を落としてイメージを小さくする
RUN npm prune --omit=dev
# 日本語を含むページのスクリーンショットを正しく描画する
RUN apt-get update \
  && apt-get install -y --no-install-recommends fonts-noto-cjk python3 python3-venv \
  && rm -rf /var/lib/apt/lists/*
RUN python3 -m venv /opt/x-post-reader-venv \
  && /opt/x-post-reader-venv/bin/python -m pip install --no-cache-dir "mcp<2"
COPY deploy/hosted/entrypoint.sh /usr/local/bin/bantoh-entrypoint.sh
# CRLF 化した作業ツリーからビルドしても起動できるよう、改行を LF へ
# 正規化してから実行権限を付ける（.gitattributes の LF 固定と二重化。
# CRLF の shebang は解釈子が見つからずコンテナが起動しない）
RUN sed -i 's/\r$//' /usr/local/bin/bantoh-entrypoint.sh \
  && chmod +x /usr/local/bin/bantoh-entrypoint.sh && mkdir -p /data
# 作業ディレクトリを /data にすることで、相対パスの DB・設定ファイルが
# すべてデータボリューム側へ落ち、コンテナ再作成でも状態が残る
WORKDIR /data
EXPOSE 8787
ENTRYPOINT ["/usr/local/bin/bantoh-entrypoint.sh"]
CMD ["node", "/repo/apps/gateway/dist/main.js"]
