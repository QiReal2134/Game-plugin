# Game-plugin

Cardien 的独立游戏扩展，包含 Level Devil 单人闯关、排行榜、云存档、好友房间、随机匹配、WebRTC P2P 状态同步和服务器中继回退。

## 安装

将本仓库 v1.0.2 和 [Cardien v2.27.0](https://github.com/QiReal2134/Cardien/releases/tag/v2.27.0) 检出到同级目录。需要社区扩展时可同时使用 [GXSC-plugin v1.5.2](https://github.com/QiReal2134/GXSC-plugin/releases/tag/v1.5.2)。从内置游戏的 GXSC v1.3.x 迁移时，请备份数据库和配置，在新目录组装三个版本并一起部署。

在 Cardien 核心目录执行 `npm run game:install -- ../Game-plugin`，然后运行 `npm run check` 并重启服务。新论坛在「站点配置」开启游戏，双插件站点在「GXSC 扩展」开启。仅拆分版 GXSC 支持同时安装。插件开关中的 `game` 控制入口和接口。

Cardien v2.26.0 及以上版本支持通过后台「系统更新」更新已安装的 Game 插件。请确认目标 Release 包含匹配核心与所有已安装插件版本的组合包及同名 `.sha256`。

手动更新使用 `npm run game:replace -- ../Game-plugin`，卸载使用 `npm run game:uninstall`。重新构建并一起部署后端及前端。卸载保留数据库中的存档与历史战绩。

## 联机传输

- **自动选择**默认开启。匹配后先通过 HTTP/SSE 同步，双方支持时并行协商 WebRTC。浏览器可使用局域网直连、经 STUN 发现的公网直连或 TURN 中继。省流量模式、极慢网络和不支持 WebRTC 的浏览器直接使用服务器中继。
- **P2P 优先**即使在省流量模式也尝试 WebRTC，短暂断线时等待更久。两种 WebRTC 模式都可能向对手透露网络地址。
- **服务器中继**关闭 WebRTC。任意一方选择此项，双方都通过服务器同步。对战栏的毫秒数在 WebRTC 下表示与对手的往返时间，在 HTTP/SSE 下表示到服务器的请求耗时。

双方都支持分批 ICE 时，首次交换 SDP 最多等待 80 毫秒收集地址，较晚的地址随后分批补发。旧客户端继续一次性交换 SDP。自动选择会在持续拥塞、断线或收不到数据时回退到服务器，并在原对局内尝试重连。中继每 70 毫秒最多发送一个最新快照，最多同时等待两个请求。服务器按页面标识和序号丢弃旧帧。

## 部署

`GAME_STUN_URLS` 和 `GAME_TURN_URLS` 均接受逗号分隔的地址。可同时提供 TURN 的 UDP、TCP 和 TLS 入口，例如 `turn:relay.example.test:3478?transport=udp,turn:relay.example.test:3478?transport=tcp,turns:relay.example.test:443?transport=tcp`。地址须对应已部署的服务。

只有 `GAME_TURN_URLS`、`GAME_TURN_USERNAME` 和 `GAME_TURN_CREDENTIAL` 全部配置时才启用 TURN。这组凭据会发给匹配成功的 WebRTC 客户端，请使用受限的 TURN 客户端凭据并定期轮换。请勿填写 TURN 服务器的管理密码或签名密钥。无 TURN 配置也可直连或使用 HTTP/SSE。
