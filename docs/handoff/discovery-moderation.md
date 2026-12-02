# 发现页举报运营交接

上线顺序：先备份并应用增量迁移 `20261130000000_discovery_moderation`，再部署后台并核验，最后发新版客户端。旧客户端不会显示新按钮；如果回滚服务，保留新表和数据，下架过滤依赖新版后端，部署旧代码可能重新显示已下架故事。

对尚未应用该迁移的现有生产账号库，仅在明确批准后使用 `npm run deploy:backend -- --confirm-live --apply-discovery-migration`。这个开关专用于单条发现页迁移，检查既有迁移名称及校验值、镜像内脚本和同名表/列，并先生成校验过的 `orange_account-before-discovery.sql.gz`。后续常规发布不用此开关。配置运营邮箱时通过受限环境提供 `MODERATION_NOTIFY_EMAIL`。

已部署版本：`r20261130083726-00d53371`。迁移、健康检查和后台命令已核验；备份位于 `/opt/orange-glow-account/backups/r20261130083726-00d53371/`。运营收件已配置，SMTP 认证通过；生产 SMTP 已接受一封测试提醒 `SMTP-CHECK-20261130`，未写入举报记录，实际收件待确认。

生产须配置 `MODERATION_NOTIFY_EMAIL` 为受限的运营收件箱，通过既有服务器 SMTP 发送。未配置时仍可从数据库查看待处理案件，但不会发送提醒。提醒只包含案件编号，不发正文、图片或举报账号。后台每分钟扫描；失败按 5、10、20、40 分钟延退，最多五次后标记失败，可手动重派。SMTP 接收不等于实际投递；服务崩溃时可能重发同一案件编号。

以下命令只在有权限的后端环境运行，`DATABASE_URL` 必须指向所在环境：

```sh
npm run discovery:moderation -- list
npm run discovery:moderation -- list 2
npm run discovery:moderation -- show <案件编号>
MODERATION_OPERATOR=operator-name npm run discovery:moderation -- hide <案件编号>
MODERATION_OPERATOR=operator-name npm run discovery:moderation -- dismiss <案件编号>
MODERATION_OPERATOR=operator-name npm run discovery:moderation -- requeue <案件编号>
```

运营在上线前指定值守人员、验证邮件实际到达及后台访问权限，以 24 小时内查阅新举报为目标。不访问已撤回或删除故事的私有正文；日志和工单不得转存私人内容。相同案件重复处理不会覆盖已记录的决议。

应用打包、真机验收和复审录屏由发行方负责。录屏使用待提交版本和合成测试故事，从启动与注册、登录开始，再演示「发现 → 公开日记 → 更多操作 → 举报、屏蔽 → 返回发现验证隐藏 → 我的 → 已屏蔽的作者 → 解除」，并用不同于固定审核账号的测试账号演示注销。独立的发布前过滤及公开联系方式仍须核对，本次没有实现发布前审核。
