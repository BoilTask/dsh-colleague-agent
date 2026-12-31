# Releasing

发布是显式动作：先在本地准备好版本，推送 `v*.*.*` tag 后由 GitHub Actions 的
[`release.yml`](https://github.com/BoilTask/dsh-colleague-agent/blob/main/.github/workflows/release.yml)
校验、测试、打包并创建 GitHub Release；配置好 npm Trusted Publishing 后，同一个 workflow 还会向 npm 提交发布（staged publish），维护者再用 2FA 批准。

## 1. 准备版本

1. 更新 [`CHANGELOG.md`](CHANGELOG.md)；
2. 在 `package.json` 中修改 `version`（SemVer，例如 `0.1.1`）；
3. 本地验证并提交：

```sh
npm ci
npm test
npm run check:privacy
npm pack --dry-run
git commit -am "chore(release): v0.1.1"
git tag v0.1.1
git push origin main --follow-tags
```

## 2. GitHub Actions 自动执行

tag 推送触发 `Release` workflow：

- 校验 tag 名称（`v<version>`）与 `package.json` 的 `version` 完全一致；
- 运行 `npm ci`、`npm run check:privacy`、`npm test`、`npm pack --dry-run`；
-  `npm pack` 生成 tarball 并创建同名 GitHub Release，附上 `.tgz` 产物与自动生成的 release notes；
- 若仓库变量 `NPM_PUBLISH` 设为 `true`，最后执行 `npm stage publish` 向 npm 提交 staged publish（需要先完成下面第 3 步）。

版本号不匹配或任一检查失败时 workflow 直接失败，不会创建 Release 或发布 npm。

## 3. 一次性配置 npm Trusted Publishing（OIDC）

1. 登录 npmjs.com → 包 `dsh-colleague-agent` → **Settings → Trusted publishing**；
2. 选择 **GitHub Actions**，填写：
   - Organization or user：`BoilTask`
   - Repository：`dsh-colleague-agent`
   - Workflow filename：`release.yml`
   - Allowed actions：至少保留 **npm stage publish**。
3. 在 GitHub 仓库 **Settings → Secrets and variables → Actions → Variables** 新增
   `NPM_PUBLISH = true`。

注意：npm 要求新建的 trusted publisher 配置在 **2 天内**完成首次成功发布来激活，否则配置会过期需要重建；因此请在准备发版时再创建它。

配置好后，推送 tag 时 workflow 会执行 `npm stage publish`，npm 返回待批准的 stage；用维护者账号在 npmjs.com 的 **Staged Packages** 页面或本地
`npm stage list` / `npm stage approve <stage-id>` 完成 2FA 批准后，版本才会成为正式发布。

如果暂时不想配置 Trusted Publishing：不设置仓库变量即可，Actions 仍会完成测试与 GitHub Release，只是跳过 npm 步骤；需要发布 npm 时在本地登录后执行 `npm publish`（按 npm 提示完成 passkey/2FA 与 staged publish 批准）。

## 4. 发布后确认

```sh
npm view dsh-colleague-agent version
npm view dsh-colleague-agent dist-tags
```

并在一个干净的 DSH profile 中通过 **Plugins → Add plugin → `dsh-colleague-agent`** 安装对应版本做冒烟验证。
