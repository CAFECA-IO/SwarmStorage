# Info: (20261214 - Luphia)
# SwarmStorage 公鏈節點：把 swarm.key 與啟動設定腳本包進映像。
# 不用 bind mount：snap 版 Docker 讀不到家目錄以外 (例如 /workspace) 的檔案，掛載進去會是空的。
# 以 repo 根目錄為 build context (見 docker-compose.yml)；只送出 Dockerfile.dockerignore 允許的檔案
FROM ipfs/kubo:v0.43.2
# 不用 COPY --chmod：BuildKit 會把同一個權限套到自動建立的 /etc/ipfs，資料夾少了 x，ipfs 使用者進不去
COPY swarm.key /etc/ipfs/swarm.key
RUN chmod 0755 /etc/ipfs && chmod 0644 /etc/ipfs/swarm.key
COPY --chmod=0755 deploy/ipfs/001-private-network.sh /container-init.d/001-private-network.sh
