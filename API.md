# 服务端接口与规则

| 方法与路径 | 用途与身份 |
| --- | --- |
| GET /api/health | 服务状态与运行模式 |
| GET /api/invitation?code= | 邀请卡的活动名称、时间及费用，返回有限字段 |
| POST /api/session | 正式模式校验微信临时 code 或社区运营凭证；演示模式使用演示人物 |
| GET /api/state | 使用会话获取当前成员或运营权限范围内的状态 |
| POST /api/action | 提交 action 和 data，按成员或运营权限写入 |
| POST /api/logout | 服务端注销当前会话 |

会话使用 `Authorization: Bearer <token>`。正式模式只存散列后的会话标识及 OpenID 派生标识。年龄按北京时间比较，出生日期用于计算年龄，服务端不持久化该日期。登记称呼用于服务台核对。流水金额采用整数人民币分。运营提供的收退款凭证仅在运营视图显示。

| 身份 | 核心业务操作 |
| --- | --- |
| 注册成员 | register、createGroup、joinGroup、publishEvent、book、cancelBooking、makeInvite、acceptInvite、redeem、cancelOrder |
| 运营 | verifyMember、approveGroup、enableSubsidy、recordPaid、checkIn、cancelEvent、finishEvent、confirmCashAdjustment、reviewReferral、saveGood、fulfillOrder、saveSettings |

积分开关可控制新增奖励。独立签到发放由场次和参与者约束，首次20分，后续10分且每月最多三次。参与积分且完成主持的群主每月最多两次各30分。直邀由一个自然人对一个新成员独立归集，满七日复核后一次30分且每月最多三次。每人有一条首到归属。

报名占位、锁余额、权益库存和机构预算在同一个写事务更新。活动取消或未签到释放补贴锁，已登记款项生成待退款。核销消耗积分和机构预算。正式试点建议对事件、人员、资金和履约日结。
