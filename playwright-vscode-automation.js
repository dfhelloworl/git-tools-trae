/**
 * Trae 自动化执行器（Playwright + Electron）
 *
 * 安装:
 *   npm install playwright
 *
 * 运行示例:
 *   node playwright-vscode-automation.js --project ~/my/repo --prompt "修复 lint 问题" --new-session
 *   node playwright-vscode-automation.js --project ~/my/repo --prompt-list ./test-question-list.txt
 *
 * 说明:
 * - 固定模型（默认 GPT-5.3-Codex，可通过 --model 覆盖）
 * - 默认切换到非自动模式（manual，可通过 --mode 覆盖）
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

// ===================== 用户配置区（按需修改） =====================
// 说明：命令行参数优先级高于 USER_CONFIG。
const USER_CONFIG = {
    // 目标仓库路径，留空默认使用当前目录
    projectPath: '/Users/dengfei/project/trae-tool',
    // 单轮问题（与 promptListPath 二选一）
    prompt: '优化一下代码结构增加可读性',
    // 问题列表文件（.txt/.json），每行一个问题；设置后会逐轮执行
    promptListPath: '/Users/dengfei/project/trae-tool/test-question-list.txt',
    // 是否首轮新会话
    newSession: true,
    // 模型（可改）
    modelName: 'GPT-5.3-Codex',
    // 模型校验是否严格失败（true=未确认到目标模型就报错）
    strictModelValidation: false,
    // manual | auto
    runMode: 'manual',
    // true=不询问直接提交；false=提交前人工确认
    autoApprove: false,
    // true=PR 创建失败时中断；false=仅告警并继续
    strictPrCreation: false,
    // true=保留窗口便于调试
    debug: false
};
// ==============================================================

const DEFAULTS = {
    executablePath: '/Applications/Trae.app/Contents/MacOS/Electron',
    modelName: 'GPT-5.3-Codex',
    strictModelValidation: false,
    strictPrCreation: false,
    runMode: 'manual',
    stateFileName: '.trae-automation-state.json',
    completionTexts: ['任务完成', 'completed', 'done'],
    waitUiMs: 10000,
    waitStepMs: 1000,
    waitTimeoutMs: 20 * 60 * 1000,
    useSandboxHome: true
};

const SELECTORS = {
    newSession: ['[data-testid="ai-chat-create-new-session"]'],
    soloCoder: [
        '[data-testid="ai-mode-solo-coder"]',
        '[data-testid="solo-coder"]',
        '[data-testid*="solo"][data-testid*="coder"]',
        '[aria-label*="SOLO Coder"]',
        '[aria-label*="Solo Coder"]',
        'text=SOLO Coder',
        'text=Solo Coder'
    ],
    modelTrigger: [
        '[data-testid="ai-model-selector"]',
        '[data-testid="model-selector"]',
        '.model-selector',
        'button:has-text("Model")'
    ],
    manualMode: [
        '[data-testid*="manual"]',
        '[data-testid*="non-auto"]',
        '[data-testid*="normal-mode"]',
        'text=Manual',
        'text=手动',
        'text=非自动'
    ],
    autoMode: [
        '[data-testid="ai-mode-auto"]',
        '[data-testid*="auto-mode"]',
        '[data-testid*="auto"]',
        'text=Auto',
        'text=自动'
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

function loadPromptList(listPath) {
    const absPath = expandHome(listPath);
    if (!fs.existsSync(absPath)) {
        throw new Error(`问题列表文件不存在: ${absPath}`);
    }
    const raw = fs.readFileSync(absPath, 'utf8').trim();
    if (!raw) {
        throw new Error(`问题列表为空: ${absPath}`);
    }
    if (absPath.endsWith('.json')) {
        const parsed = JSON.parse(raw);
        if (!Array.isArray(parsed)) {
            throw new Error('JSON 列表格式错误，需为字符串数组。');
        }
        return parsed.map(item => String(item).trim()).filter(Boolean);
    }
    return raw
        .split('\n')
        .map(line => line.trim())
        .filter(line => Boolean(line) && !line.startsWith('#'));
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

function ensureElectronWritableHome(repoRoot) {
    const runtimeHome = path.join(repoRoot, '.trae-runtime-home');
    const appDir = path.join(runtimeHome, 'Library', 'Application Support', 'Trae', 'logs');
    const extDir = path.join(runtimeHome, '.trae', 'extensions');
    fs.mkdirSync(appDir, { recursive: true });
    fs.mkdirSync(extDir, { recursive: true });
    return runtimeHome;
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

function shellQuote(value) {
    return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function buildPrCreateCommand(repoSlug, baseBranch, headBranch, title) {
    const body = `Auto-generated by trae automation.\nhead: ${headBranch}\nbase: ${baseBranch}`;
    return [
        'gh pr create',
        '--repo', shellQuote(repoSlug),
        '--base', shellQuote(baseBranch),
        '--head', shellQuote(headBranch),
        '--title', shellQuote(title),
        '--body', shellQuote(body)
    ].join(' ');
}

function buildCompareUrl(repoSlug, baseBranch, headBranch, title) {
    const base = encodeURIComponent(baseBranch);
    const head = encodeURIComponent(headBranch);
    const titleQuery = encodeURIComponent(title);
    return `https://github.com/${repoSlug}/compare/${base}...${head}?expand=1&title=${titleQuery}`;
}

function openUrl(url) {
    const res = spawnSync('open', [url], { encoding: 'utf8' });
    return res.status === 0;
}

async function clickFirstVisible(page, selectors, timeoutMs = 5000, force = true) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        for (const selector of selectors) {
            const loc = page.locator(selector).first();
            if (await loc.count() > 0 && await loc.isVisible().catch(() => false)) {
                await loc.scrollIntoViewIfNeeded().catch(() => undefined);
                let clicked = false;
                try {
                    await loc.click({ force });
                    clicked = true;
                } catch (_) {
                    clicked = false;
                }
                if (clicked) return true;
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
                let clicked = false;
                try {
                    await loc.click({ force });
                    clicked = true;
                } catch (_) {
                    clicked = false;
                }
                if (clicked) return true;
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
            await loc.click({ force: true }).catch(() => undefined);
            await page.waitForTimeout(120);

            // 输入框可能是 contenteditable，优先走键盘输入，失败再走 DOM 注入。
            try {
                await page.keyboard.press('Meta+A').catch(() => undefined);
                await page.keyboard.press('Backspace').catch(() => undefined);
                await page.keyboard.type(prompt, { delay: 8 });
            } catch (_) {
                await loc.evaluate((el, text) => {
                    if ('value' in el) {
                        el.value = text;
                    } else {
                        el.textContent = text;
                    }
                    el.dispatchEvent(new Event('input', { bubbles: true }));
                    el.dispatchEvent(new Event('change', { bubbles: true }));
                }, prompt).catch(() => undefined);
            }

            const entered = await loc.evaluate((el) => {
                if ('value' in el) return String(el.value || '').trim();
                return String(el.textContent || '').trim();
            }).catch(() => '');

            if (entered.length > 0) {
                return true;
            }
        }
    }
    return false;
}

function escapeRegExp(input) {
    return input.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function clickModelOptionExact(page, modelName, timeoutMs = 6000) {
    const exactPattern = new RegExp(`^\\s*${escapeRegExp(modelName)}\\s*$`, 'i');
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const exactByText = page.getByText(exactPattern).first();
        if (await exactByText.count() > 0 && await exactByText.isVisible().catch(() => false)) {
            await exactByText.click({ force: true }).catch(() => undefined);
            return true;
        }

        // 兜底：在候选项里找文本完全等于 modelName 的节点
        const clicked = await page.evaluate((target) => {
            const all = Array.from(document.querySelectorAll('*'));
            for (const el of all) {
                const text = (el.textContent || '').trim();
                if (text.toLowerCase() === target.toLowerCase()) {
                    const rect = el.getBoundingClientRect();
                    const visible = rect.width > 0 && rect.height > 0;
                    if (visible) {
                        el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
                        return true;
                    }
                }
            }
            return false;
        }, modelName).catch(() => false);
        if (clicked) return true;

        await page.waitForTimeout(250);
    }
    return false;
}

async function selectFixedModel(page, modelName, strictModelValidation = false) {
    await clickFirstVisible(page, SELECTORS.modelTrigger, 4000);
    const selected = await clickModelOptionExact(page, modelName, 7000);
    if (!selected) {
        throw new Error(`未找到指定模型: ${modelName}`);
    }

    // 切换后验证，避免选中相似模型（如 5.4）
    await page.waitForTimeout(250);
    const modelMatched = await page.evaluate((target) => {
        const normalizedTarget = target.trim().toLowerCase();
        const trigger = document.querySelector('[data-testid="ai-model-selector"], [data-testid="model-selector"], .model-selector');
        const triggerText = (trigger?.textContent || '').trim().toLowerCase();
        if (triggerText && triggerText.includes(normalizedTarget)) return true;

        const nodes = Array.from(document.querySelectorAll('*'));
        return nodes.some((el) => {
            const text = (el.textContent || '').trim().toLowerCase();
            if (!text.includes(normalizedTarget)) return false;
            const cls = String(el.className || '').toLowerCase();
            const selected = el.getAttribute('aria-selected') === 'true' || el.getAttribute('aria-pressed') === 'true';
            return selected || cls.includes('active') || cls.includes('selected');
        });
    }, modelName).catch(() => false);

    if (!modelMatched) {
        const message = `模型校验未确认当前模型为: ${modelName}（可能已切换成功，但未命中校验标记）`;
        if (strictModelValidation) {
            throw new Error(message);
        }
        console.warn(`⚠️ ${message}`);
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

async function autoAnswerModelQuestion(page, state) {
    // 仅处理“等待操作 + 下一个”类型的问题卡，避免误点其他按钮（如打开官网）
    const result = await page.evaluate((handledKeys, minIntervalMs, lastActionAt) => {
        const isVisible = (el) => {
            const rect = el.getBoundingClientRect();
            if (rect.width <= 0 || rect.height <= 0) return false;
            const style = window.getComputedStyle(el);
            return style.visibility !== 'hidden' && style.display !== 'none' && style.pointerEvents !== 'none';
        };
        const textOf = (el) => (el.textContent || '').trim();

        const nextButtons = Array.from(document.querySelectorAll('button,[role="button"]'))
            .filter((el) => isVisible(el) && /^下一个$|^Next$/i.test(textOf(el)));
        if (nextButtons.length === 0) return { acted: false, key: '', reason: 'no-next' };

        for (const nextBtn of nextButtons) {
            let container = nextBtn;
            for (let i = 0; i < 10 && container; i += 1) {
                const txt = textOf(container);
                if (/正在等待你的操作|请选择|你希望|选择一个|\/\d+/.test(txt)) break;
                container = container.parentElement;
            }
            if (!container || !isVisible(container)) continue;

            const containerText = textOf(container);
            const stepMatch = containerText.match(/(\d+\s*\/\s*\d+)/);
            const key = stepMatch ? stepMatch[1].replace(/\s+/g, '') : containerText.slice(0, 40);
            if (!key) continue;
            if (handledKeys.includes(key)) continue;
            if (Date.now() - lastActionAt < minIntervalMs) continue;

            // 先选第一项：优先点 radio；否则点第一条候选行
            const radios = Array.from(container.querySelectorAll('[role="radio"], input[type="radio"], .semi-radio, .radio'))
                .filter((el) => isVisible(el));
            if (radios.length > 0) {
                radios[0].dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
            } else {
                const optionRows = Array.from(container.querySelectorAll('label,li,div'))
                    .filter((el) => {
                        if (!isVisible(el)) return false;
                        const t = textOf(el);
                        if (!t) return false;
                        if (/取消|下一个|Next|其他|关闭|返回|稍后/i.test(t)) return false;
                        return t.length >= 2;
                    });
                if (optionRows.length > 0) {
                    optionRows[0].dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
                }
            }

            nextBtn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
            return { acted: true, key, reason: 'picked-first-then-next' };
        }
        return { acted: false, key: '', reason: 'no-target-container' };
    }, Array.from(state.handledQuestionKeys), state.minIntervalMs, state.lastActionAt).catch(() => ({ acted: false, key: '', reason: 'eval-error' }));

    if (result.acted) {
        state.lastActionAt = Date.now();
        if (result.key) {
            state.handledQuestionKeys.add(result.key);
        }
        console.log(`🤖 已自动应答提问: ${result.key || 'unknown-step'}`);
        return true;
    }
    return false;
}

function startPermissionWatcher(page) {
    let running = true;
    const autoAnswerState = {
        handledQuestionKeys: new Set(),
        lastActionAt: 0,
        minIntervalMs: 1200
    };
    const loop = async () => {
        while (running) {
            await autoAllowPermissions(page).catch(() => undefined);
            await autoAnswerModelQuestion(page, autoAnswerState).catch(() => undefined);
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

async function isSoloCoderActive(page) {
    const indicatorSelectors = [
        '[data-testid="ai-mode-solo-coder"][aria-selected="true"]',
        '[data-testid="solo-coder"][aria-selected="true"]',
        '[data-testid*="solo"][aria-selected="true"]',
        '[data-testid*="solo"][aria-pressed="true"]',
        '[data-testid*="solo"].active',
        '[data-testid*="solo"].selected'
    ];
    for (const selector of indicatorSelectors) {
        const loc = page.locator(selector).first();
        if (await loc.count() > 0 && await loc.isVisible().catch(() => false)) {
            return true;
        }
    }

    return page.evaluate(() => {
        const nodes = Array.from(document.querySelectorAll('*'));
        const soloNodes = nodes.filter((el) => /solo\s*coder/i.test((el.textContent || '').trim()));
        return soloNodes.some((el) => {
            const cls = String(el.className || '').toLowerCase();
            const selected = el.getAttribute('aria-selected') === 'true' || el.getAttribute('aria-pressed') === 'true';
            return selected || cls.includes('active') || cls.includes('selected');
        });
    }).catch(() => false);
}

async function ensureSoloCoderMode(page) {
    if (await isSoloCoderActive(page)) return true;

    const textVariants = ['SOLO Coder', 'Solo Coder', 'SOLO', 'Solo'];
    for (let i = 0; i < 4; i += 1) {
        const bySelector = await clickFirstVisible(page, SELECTORS.soloCoder, 2500);
        if (!bySelector) {
            await clickByText(page, textVariants, 2500);
        }
        await page.waitForTimeout(300);
        if (await isSoloCoderActive(page)) return true;
    }
    return false;
}

async function isAutoModeActive(page) {
    const selectedAutoSelectors = [
        '[data-testid="ai-mode-auto"][aria-selected="true"]',
        '[data-testid*="auto"][aria-selected="true"]',
        '[data-testid*="auto"][aria-pressed="true"]',
        '[data-testid*="auto"].active',
        '[data-testid*="auto"].selected'
    ];
    for (const selector of selectedAutoSelectors) {
        const loc = page.locator(selector).first();
        if (await loc.count() > 0 && await loc.isVisible().catch(() => false)) {
            return true;
        }
    }
    return page.evaluate(() => {
        const nodes = Array.from(document.querySelectorAll('*'));
        const autoNodes = nodes.filter((el) => /(^|\s)(auto|自动)(\s|$)/i.test((el.textContent || '').trim()));
        return autoNodes.some((el) => {
            const cls = String(el.className || '').toLowerCase();
            const selected = el.getAttribute('aria-selected') === 'true' || el.getAttribute('aria-pressed') === 'true';
            return selected || cls.includes('active') || cls.includes('selected');
        });
    }).catch(() => false);
}

async function ensureNonAutoMode(page) {
    if (!(await isAutoModeActive(page))) return true;

    for (let i = 0; i < 3; i += 1) {
        const manualClicked = await clickFirstVisible(page, SELECTORS.manualMode, 2000) || await clickByText(page, ['Manual', '手动', '非自动'], 2000);
        if (!manualClicked) {
            // 某些 UI 里 auto 是 toggle，点击一次可切回非自动
            await clickFirstVisible(page, SELECTORS.autoMode, 1500).catch(() => undefined);
        }
        await page.waitForTimeout(300);
        if (!(await isAutoModeActive(page))) return true;
    }
    return false;
}

async function setupTraeContext(page, options) {
    if (options.runMode === 'manual') {
        const manualOk = await ensureNonAutoMode(page);
        if (!manualOk) {
            console.warn('⚠️ 未确认切到非自动模式。请手动切换为 Manual/非自动后重试。');
        } else {
            console.log('✅ 已切换到非自动模式');
        }
    }

    const soloOk = await ensureSoloCoderMode(page);
    if (!soloOk) {
        console.warn('⚠️ 未能切换到 SOLO Coder。请先手动切换后重试。');
    }

    await selectFixedModel(page, options.modelName, options.strictModelValidation);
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
    const prompt = args.prompt || USER_CONFIG.prompt || process.env.TRAE_PROMPT;
    const promptListPath = args['prompt-list'] || USER_CONFIG.promptListPath;
    const promptList = promptListPath ? loadPromptList(promptListPath) : [];
    if (!prompt && promptList.length === 0) {
        throw new Error('缺少输入。请在 USER_CONFIG.prompt 或 USER_CONFIG.promptListPath 填写问题。');
    }

    const projectPath = expandHome(args.project || USER_CONFIG.projectPath || process.cwd());
    const modelName = args.model || USER_CONFIG.modelName || process.env.TRAE_MODEL || DEFAULTS.modelName;
    const strictModelValidation = Boolean(
        args['strict-model-validation']
        || USER_CONFIG.strictModelValidation
        || DEFAULTS.strictModelValidation
    );
    const strictPrCreation = Boolean(
        args['strict-pr-creation']
        || USER_CONFIG.strictPrCreation
        || DEFAULTS.strictPrCreation
    );
    const runMode = args.mode || USER_CONFIG.runMode || process.env.TRAE_RUN_MODE || DEFAULTS.runMode;
    const newSession = Boolean(args['new-session'] || USER_CONFIG.newSession);
    const autoApprove = Boolean(args.yes || args['auto-approve'] || USER_CONFIG.autoApprove);
    const debug = Boolean(args.debug || USER_CONFIG.debug);
    const prompts = prompt ? [prompt] : promptList;

    console.log('📂 项目目录:', projectPath);
    console.log('🤖 固定模型:', modelName);
    console.log('🔍 严格模型校验:', strictModelValidation);
    console.log('🔒 严格 PR 创建:', strictPrCreation);
    console.log('⚙️ 运行模式:', runMode);
    console.log('🆕 首轮新会话:', newSession || Boolean(promptListPath));
    console.log('✅ 自动确认:', autoApprove);
    console.log('🧪 本次问题数量:', prompts.length);

    const repoRoot = ensureGitRepo(projectPath);
    const { remoteName, repoSlug } = getCurrentRepoInfo(repoRoot);
    const mainBranch = detectMainBranch(repoRoot, remoteName);
    const { statePath } = loadState(repoRoot, DEFAULTS.stateFileName);
    console.log('🌿 主干分支:', mainBranch);
    console.log('🔗 本仓库(fork):', repoSlug);

    for (let i = 0; i < prompts.length; i += 1) {
        const roundPrompt = prompts[i];
        const roundNewSession = i === 0 ? (newSession || Boolean(promptListPath)) : false;
        const currentState = loadState(repoRoot, DEFAULTS.stateFileName).data;
        const prBaseBranch = (!roundNewSession && currentState.lastRoundBranch) ? currentState.lastRoundBranch : mainBranch;
        const branchName = createRoundBranch(repoRoot, roundNewSession);

        console.log(`\n🚀 开始第 ${i + 1}/${prompts.length} 轮`);
        console.log('🎯 本轮 PR base:', prBaseBranch);
        console.log('✅ 已创建分支:', branchName);

        const runtimeHome = DEFAULTS.useSandboxHome ? ensureElectronWritableHome(repoRoot) : process.env.HOME;
        const electronApp = await electron.launch({
            executablePath: DEFAULTS.executablePath,
            args: [projectPath],
            env: {
                ...process.env,
                HOME: runtimeHome
            }
        });

        const window = await electronApp.firstWindow();

        try {
            const result = await runUiRound(electronApp, window, {
                prompt: roundPrompt,
                modelName,
                newSession: roundNewSession,
                runMode,
                strictModelValidation
            });
            const sessionId = result.sessionId;
            console.log('🆔 sessionId:', sessionId);

            if (!hasGitChanges(repoRoot)) {
                console.log('ℹ️ 没有检测到代码改动，跳过 commit/push/PR。');
                continue;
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

            try {
                const prUrl = createPr(repoRoot, repoSlug, prBaseBranch, branchName, sessionId);
                console.log('✅ 已创建 PR:', prUrl);
            } catch (prError) {
                const fallbackCmd = buildPrCreateCommand(repoSlug, prBaseBranch, branchName, sessionId);
                const compareUrl = buildCompareUrl(repoSlug, prBaseBranch, branchName, sessionId);
                console.warn('⚠️ 创建 PR 失败，但本轮代码已提交并推送。');
                console.warn(`⚠️ 原因: ${prError.message}`);
                const opened = openUrl(compareUrl);
                if (opened) {
                    console.warn('👉 已自动打开 PR 创建页面，请在浏览器点 Create pull request。');
                } else {
                    console.warn('👉 未能自动打开浏览器，请手动打开以下链接创建 PR:');
                }
                console.warn(`👉 PR 创建链接: ${compareUrl}`);
                console.warn('👉 请先执行: gh auth login');
                console.warn(`👉 然后手动执行: ${fallbackCmd}`);
                if (strictPrCreation) {
                    throw prError;
                }
            }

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
            if (!debug) {
                await electronApp.close().catch(() => undefined);
            } else {
                console.log('🐞 debug 模式保留 Trae 窗口。');
            }
        }
    }
}

main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
});
