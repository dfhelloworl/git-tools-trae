/**
 * Trae 自动化执行器（Playwright + Electron）
 *
 * 安装:
 *   npm install playwright
 *
 * 运行示例:
 *   node playwright-vscode-automation.js --project ~/my/repo --prompt "修复 lint 问题" --new-session
 *
 * 说明:
 * - 固定模型（默认 DeepSeek-Chat，可通过 --model 覆盖）
 * - 权限弹窗统一自动允许
 * - 每轮前创建分支，结束后提交并推送
 * - 自动创建 PR（同 session 合上一轮分支；新 session 合主干）
 * - PR 标题使用 sessionId（模型出话后双击 SOLO Coder 并读取剪贴板）
 */

const { _electron: electron } = require('playwright');
const path = require('path');
const os = require('os');
const fs = require('fs');
const readline = require('readline');
const { execSync, spawnSync } = require('child_process');

const DEFAULTS = {
    executablePath: '/Applications/Trae.app/Contents/MacOS/Electron',
    modelName: 'DeepSeek-Chat',
    stateFileName: '.trae-automation-state.json',
    completionTexts: ['任务完成', 'completed', 'done'],
    waitUiMs: 10000,
    waitStepMs: 1000,
    waitTimeoutMs: 20 * 60 * 1000
};

const SELECTORS = {
    newSession: ['[data-testid="ai-chat-create-new-session"]'],
    soloCoder: [
        '[data-testid="ai-mode-solo-coder"]',
        '[data-testid="solo-coder"]',
        'text=SOLO Coder',
        'text=Solo Coder'
    ],
    modelTrigger: [
        '[data-testid="ai-model-selector"]',
        '[data-testid="model-selector"]',
        '.model-selector',
        'button:has-text("Model")'
    ],
    chatInput: ['.chat-input-v2-input-box-editable', '[contenteditable="true"]'],
    sendButton: ['.chat-input-v2-send-button', '[data-testid="send-button"]'],
    copyAll: ['.icd-btn.copy-all', '[data-testid="copy-all"]']
};

function expandHome(filepath) {
    if (!filepath) return filepath;
    if (filepath.startsWith('~/')) {
        return path.join(os.homedir(), filepath.slice(2));
    }
    return filepath;
}

function parseArgs(argv) {
    const result = {};
    for (let i = 0; i < argv.length; i += 1) {
        const arg = argv[i];
        if (!arg.startsWith('--')) continue;
        const key = arg.slice(2);
        const next = argv[i + 1];
        if (!next || next.startsWith('--')) {
            result[key] = true;
        } else {
            result[key] = next;
            i += 1;
        }
    }
    return result;
}

function runGit(cwd, command) {
    return execSync(`git ${command}`, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function safeRunGit(cwd, command) {
    try {
        return runGit(cwd, command);
    } catch (_) {
        return '';
    }
}

function ensureGitRepo(projectPath) {
    const repoRoot = safeRunGit(projectPath, 'rev-parse --show-toplevel');
    if (!repoRoot) {
        throw new Error(`目录不是 git 仓库: ${projectPath}`);
    }
    return repoRoot;
}

function getCurrentRepoInfo(repoRoot) {
    const remoteName = safeRunGit(repoRoot, 'rev-parse --abbrev-ref --symbolic-full-name @{u}')
        .split('/')[0] || 'origin';
    const remoteUrl = safeRunGit(repoRoot, `remote get-url ${remoteName}`) || safeRunGit(repoRoot, 'remote get-url origin');
    if (!remoteUrl) {
        throw new Error('未找到 git remote，请先配置 fork 仓库 remote。');
    }

    const repoSlug = parseRepoSlugFromRemote(remoteUrl);
    if (!repoSlug) {
        throw new Error(`无法解析 remote 地址: ${remoteUrl}`);
    }
    return { remoteName: remoteName || 'origin', remoteUrl, repoSlug };
}

function parseRepoSlugFromRemote(remoteUrl) {
    // 支持:
    // - git@github.com:owner/repo.git
    // - https://github.com/owner/repo.git
    const sshMatch = remoteUrl.match(/^[^@]+@[^:]+:([^/]+\/[^/]+?)(?:\.git)?$/);
    if (sshMatch) return sshMatch[1];
    const httpsMatch = remoteUrl.match(/^https?:\/\/[^/]+\/([^/]+\/[^/]+?)(?:\.git)?$/);
    if (httpsMatch) return httpsMatch[1];
    return '';
}

function detectMainBranch(repoRoot, remoteName) {
    const remoteHead = safeRunGit(repoRoot, `symbolic-ref refs/remotes/${remoteName}/HEAD`);
    if (remoteHead && remoteHead.includes('/')) {
        return remoteHead.split('/').pop();
    }

    const localBranches = safeRunGit(repoRoot, 'branch --format="%(refname:short)"')
        .split('\n').map(s => s.trim()).filter(Boolean);
    const remoteBranches = safeRunGit(repoRoot, `branch -r --format="%(refname:short)"`)
        .split('\n').map(s => s.trim().replace(`${remoteName}/`, '')).filter(Boolean);

    const candidates = ['main', 'master', 'develop', 'devleop'];
    for (const name of candidates) {
        if (localBranches.includes(name) || remoteBranches.includes(name)) {
            return name;
        }
    }
    throw new Error('无法识别主干分支（main/master/develop/devleop），请先创建并推送主干。');
}

function loadState(repoRoot, stateFileName) {
    const statePath = path.join(repoRoot, stateFileName);
    if (!fs.existsSync(statePath)) {
        return { statePath, data: {} };
    }
    try {
        return {
            statePath,
            data: JSON.parse(fs.readFileSync(statePath, 'utf8'))
        };
    } catch (_) {
        return { statePath, data: {} };
    }
}

function saveState(statePath, data) {
    fs.writeFileSync(statePath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

function createRoundBranch(repoRoot, newSession) {
    const ts = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
    const branchName = newSession ? `auto/session-${ts}` : `auto/round-${ts}`;
    runGit(repoRoot, `checkout -b ${branchName}`);
    return branchName;
}

function hasGitChanges(repoRoot) {
    const status = safeRunGit(repoRoot, 'status --porcelain');
    return Boolean(status);
}

function commitAndPush(repoRoot, remoteName, branchName, commitMessage) {
    runGit(repoRoot, 'add -A');
    runGit(repoRoot, `commit -m "${commitMessage.replace(/"/g, '\\"')}"`);
    runGit(repoRoot, `push -u ${remoteName} ${branchName}`);
}

function getGitStatusSummary(repoRoot) {
    return safeRunGit(repoRoot, 'status --short');
}

function printSubmissionPlan(plan) {
    console.log('\n🧾 ===== 提交前确认信息 =====');
    console.log(`仓库: ${plan.repoSlug}`);
    console.log(`主干: ${plan.mainBranch}`);
    console.log(`当前分支(head): ${plan.headBranch}`);
    console.log(`PR 目标分支(base): ${plan.baseBranch}`);
    console.log(`sessionId(PR 标题): ${plan.sessionId}`);
    console.log(`commit message: ${plan.commitMessage}`);
    console.log('变更摘要:');
    console.log(plan.changeSummary || '(无)');
    console.log('===========================\n');
}

function askForConfirmation(question) {
    return new Promise((resolve) => {
        const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
        rl.question(question, (answer) => {
            rl.close();
            const normalized = String(answer || '').trim().toLowerCase();
            resolve(['y', 'yes', '1', 'true'].includes(normalized));
        });
    });
}

function createPr(repoRoot, repoSlug, baseBranch, headBranch, title) {
    const ghCheck = spawnSync('gh', ['--version'], { cwd: repoRoot, encoding: 'utf8' });
    if (ghCheck.status !== 0) {
        throw new Error('未检测到 gh CLI，请先安装并 gh auth login。');
    }
    const body = [
        'Auto-generated by trae automation.',
        `head: ${headBranch}`,
        `base: ${baseBranch}`
    ].join('\n');
    const res = spawnSync(
        'gh',
        ['pr', 'create', '--repo', repoSlug, '--base', baseBranch, '--head', headBranch, '--title', title, '--body', body],
        { cwd: repoRoot, encoding: 'utf8' }
    );
    if (res.status !== 0) {
        throw new Error(`创建 PR 失败: ${res.stderr || res.stdout || '未知错误'}`);
    }
    return (res.stdout || '').trim();
}

async function clickFirstVisible(page, selectors, timeoutMs = 5000, force = true) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        for (const selector of selectors) {
            const loc = page.locator(selector).first();
            if (await loc.count() > 0 && await loc.isVisible().catch(() => false)) {
                await loc.scrollIntoViewIfNeeded().catch(() => undefined);
                await loc.click({ force }).catch(() => undefined);
                return true;
            }
        }
        await page.waitForTimeout(300);
    }
    return false;
}

async function clickByText(page, textVariants, timeoutMs = 5000, force = true) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        for (const t of textVariants) {
            const loc = page.getByText(t, { exact: false }).first();
            if (await loc.count() > 0 && await loc.isVisible().catch(() => false)) {
                await loc.scrollIntoViewIfNeeded().catch(() => undefined);
                await loc.click({ force }).catch(() => undefined);
                return true;
            }
        }
        await page.waitForTimeout(300);
    }
    return false;
}

async function fillPrompt(page, prompt) {
    for (const selector of SELECTORS.chatInput) {
        const loc = page.locator(selector).first();
        if (await loc.count() > 0 && await loc.isVisible().catch(() => false)) {
            await loc.click({ force: true });
            await loc.fill(prompt);
            return true;
        }
    }
    return false;
}

async function selectFixedModel(page, modelName) {
    await clickFirstVisible(page, SELECTORS.modelTrigger, 4000);
    const selected = await clickByText(page, [modelName], 6000);
    if (!selected) {
        throw new Error(`未找到指定模型: ${modelName}`);
    }
}

async function autoAllowPermissions(page) {
    const allowTexts = ['允许', 'Allow', '授权', '同意', 'Approve'];
    for (const txt of allowTexts) {
        const btn = page.getByRole('button', { name: new RegExp(txt, 'i') }).first();
        if (await btn.count() > 0 && await btn.isVisible().catch(() => false)) {
            await btn.click({ force: true }).catch(() => undefined);
            return true;
        }
    }
    return false;
}

function startPermissionWatcher(page) {
    let running = true;
    const loop = async () => {
        while (running) {
            await autoAllowPermissions(page).catch(() => undefined);
            await page.waitForTimeout(800).catch(() => undefined);
        }
    };
    const promise = loop();
    return async () => {
        running = false;
        await promise.catch(() => undefined);
    };
}

async function waitForCompletion(page, completionTexts, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        for (const selector of SELECTORS.copyAll) {
            const loc = page.locator(selector).first();
            if (await loc.count() > 0 && await loc.isVisible().catch(() => false)) {
                return { reason: 'copy-button' };
            }
        }
        for (const text of completionTexts) {
            const loc = page.getByText(text, { exact: false }).first();
            if (await loc.count() > 0 && await loc.isVisible().catch(() => false)) {
                return { reason: `text:${text}` };
            }
        }
        await page.waitForTimeout(DEFAULTS.waitStepMs);
    }
    throw new Error('等待模型完成超时。');
}

async function readClipboardText(electronApp) {
    return electronApp.evaluate(async ({ clipboard }) => clipboard.readText());
}

async function grabSessionId(page, electronApp) {
    const soloSelectors = [...SELECTORS.soloCoder, 'text=SOLO', 'text=Coder'];
    let dblclicked = false;
    for (const selector of soloSelectors) {
        const loc = page.locator(selector).first();
        if (await loc.count() > 0 && await loc.isVisible().catch(() => false)) {
            await loc.scrollIntoViewIfNeeded().catch(() => undefined);
            await loc.dblclick({ force: true }).catch(() => undefined);
            dblclicked = true;
            break;
        }
    }
    if (!dblclicked) {
        throw new Error('未找到 SOLO Coder 区域，无法获取 sessionId。');
    }
    await page.waitForTimeout(300);
    const text = (await readClipboardText(electronApp)).trim();
    if (!text) {
        throw new Error('剪贴板为空，获取 sessionId 失败。');
    }
    return text;
}

async function setupTraeContext(page, options) {
    const soloOk = await clickFirstVisible(page, SELECTORS.soloCoder, 5000) || await clickByText(page, ['SOLO Coder', 'Solo Coder'], 5000);
    if (!soloOk) {
        console.warn('⚠️ 未确认切换 SOLO Coder，继续执行。');
    }

    await selectFixedModel(page, options.modelName);
    console.log(`✅ 已选择模型: ${options.modelName}`);

    const started = await clickFirstVisible(page, SELECTORS.newSession, 3000);
    if (options.newSession && !started) {
        console.warn('⚠️ 未找到“新建会话”按钮，可能已在新会话中。');
    }
}

async function sendPrompt(page, prompt) {
    const filled = await fillPrompt(page, prompt);
    if (!filled) {
        throw new Error('未找到输入框，无法发送 prompt。');
    }

    const sent = await clickFirstVisible(page, SELECTORS.sendButton, 5000);
    if (!sent) {
        throw new Error('未找到发送按钮，无法发送 prompt。');
    }
}

async function runUiRound(electronApp, page, options) {
    await page.waitForLoadState('domcontentloaded');
    await page.waitForTimeout(DEFAULTS.waitUiMs);

    const stopPermissionWatcher = startPermissionWatcher(page);
    try {
        await setupTraeContext(page, options);
        await sendPrompt(page, options.prompt);
        const completed = await waitForCompletion(page, DEFAULTS.completionTexts, DEFAULTS.waitTimeoutMs);
        console.log(`✅ 模型完成，触发条件: ${completed.reason}`);
        const sessionId = await grabSessionId(page, electronApp);
        return { sessionId, completed };
    } finally {
        await stopPermissionWatcher();
    }
}

async function main() {
    const args = parseArgs(process.argv.slice(2));
    const prompt = args.prompt || process.env.TRAE_PROMPT;
    if (!prompt) {
        throw new Error('缺少 prompt。请传入 --prompt "你的问题"');
    }

    const projectPath = expandHome(args.project || process.cwd());
    const modelName = args.model || process.env.TRAE_MODEL || DEFAULTS.modelName;
    const newSession = Boolean(args['new-session']);
    const autoApprove = Boolean(args.yes || args['auto-approve']);

    console.log('📂 项目目录:', projectPath);
    console.log('🤖 固定模型:', modelName);
    console.log('🆕 新会话:', newSession);
    console.log('✅ 自动确认:', autoApprove);

    const repoRoot = ensureGitRepo(projectPath);
    const { remoteName, repoSlug } = getCurrentRepoInfo(repoRoot);
    const mainBranch = detectMainBranch(repoRoot, remoteName);
    const { statePath, data: state } = loadState(repoRoot, DEFAULTS.stateFileName);
    const prBaseBranch = (!newSession && state.lastRoundBranch) ? state.lastRoundBranch : mainBranch;

    console.log('🌿 主干分支:', mainBranch);
    console.log('🔗 本仓库(fork):', repoSlug);
    console.log('🎯 本轮 PR base:', prBaseBranch);

    const branchName = createRoundBranch(repoRoot, newSession);
    console.log('✅ 已创建分支:', branchName);

    const electronApp = await electron.launch({
        executablePath: DEFAULTS.executablePath,
        args: [projectPath]
    });

    const window = await electronApp.firstWindow();

    try {
        const result = await runUiRound(electronApp, window, { prompt, modelName, newSession });
        const sessionId = result.sessionId;
        console.log('🆔 sessionId:', sessionId);

        if (!hasGitChanges(repoRoot)) {
            console.log('ℹ️ 没有检测到代码改动，跳过 commit/push/PR。');
            return;
        }

        const commitMessage = `auto(turn): ${sessionId} | model=${modelName}`;
        const changeSummary = getGitStatusSummary(repoRoot);
        printSubmissionPlan({
            repoSlug,
            mainBranch,
            headBranch: branchName,
            baseBranch: prBaseBranch,
            sessionId,
            commitMessage,
            changeSummary
        });

        if (!autoApprove) {
            const confirmed = await askForConfirmation('是否继续执行 commit/push/create-pr？输入 y 确认: ');
            if (!confirmed) {
                console.log('⏸️ 已取消提交流程，保留当前分支与工作区改动。');
                return;
            }
        }

        commitAndPush(repoRoot, remoteName, branchName, commitMessage);
        console.log('✅ 已提交并推送');

        const prUrl = createPr(repoRoot, repoSlug, prBaseBranch, branchName, sessionId);
        console.log('✅ 已创建 PR:', prUrl);

        saveState(statePath, {
            lastSessionId: sessionId,
            lastRoundBranch: branchName,
            updatedAt: new Date().toISOString()
        });
        console.log('💾 已更新状态文件:', statePath);
    } catch (error) {
        const screenshotPath = path.join(repoRoot, `trae-automation-error-${Date.now()}.png`);
        await window.screenshot({ path: screenshotPath, fullPage: true }).catch(() => undefined);
        console.error('❌ 执行失败:', error.message);
        console.error('📸 错误截图:', screenshotPath);
        throw error;
    } finally {
        if (!args.debug) {
            await electronApp.close().catch(() => undefined);
        } else {
            console.log('🐞 debug 模式保留 Trae 窗口。');
        }
    }
}

main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
});
