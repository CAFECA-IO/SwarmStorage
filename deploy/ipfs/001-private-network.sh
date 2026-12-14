#!/bin/sh
# Info: (20261214 - Luphia)
# Kubo 容器每次啟動 daemon 前執行 (/container-init.d)：設定成只在 swarm.key 私有網路內運作
# - 移除公開 IPFS 網路的 bootstrap 節點，關閉 AutoConf (避免自動抓回公開的 bootstrap / 路由設定)
# - 私有網路 (PNet) 不支援 QUIC / WebTransport / WebRTC Direct，只用 TCP (與 WebSocket)
# - 只用自己的 DHT，不送到公開的 HTTP 路由服務；關閉 AutoTLS (需要公開網路)
# - 私有網路的其他節點以 IPFS_PEERS 環境變數提供 (以空白分隔的 multiaddr，含 /p2p/<PeerID>)
set -e

if [ ! -f /data/ipfs/swarm.key ]; then
  echo "[private-network] /data/ipfs/swarm.key not found; refusing to start on the public IPFS network" >&2
  exit 1
fi

ipfs config --json AutoConf.Enabled false
ipfs bootstrap rm --all > /dev/null
ipfs config Routing.Type dht
ipfs config --json Swarm.Transports.Network.QUIC false
ipfs config --json Swarm.Transports.Network.WebTransport false
ipfs config --json Swarm.Transports.Network.WebRTCDirect false
ipfs config --json AutoTLS.Enabled false
ipfs config --json Addresses.Swarm '["/ip4/0.0.0.0/tcp/4001", "/ip6/::/tcp/4001"]'

for peer in ${IPFS_PEERS:-}; do
  ipfs bootstrap add "$peer" > /dev/null
done

echo "[private-network] configured: $(ipfs bootstrap list | wc -l) private bootstrap peer(s)"
