/**
 * 使用 Playwright 操作 VSCode DOM
 *
 * 安装: npm install playwright
 * 运行: node playwright-vscode.js
 */

const { _electron: electron } = require('playwright');
const path = require('path');
const os = require('os');

// 展开 ~ 为用户 home 目录
function expandHome(filepath) {
    if (filepath.startsWith('~/')) {
        return path.join(os.homedir(), filepath.slice(2));
    }
    return filepath;
}

async function main() {
    // 要打开的目录（支持 ~ 展开）
    const projectPath = expandHome('~/agents/coding-rubric/uploads/b739_pre/');

    console.log('📂 打开目录:', projectPath);

    // 启动 Trae/VSCode
    const electronApp = await electron.launch({
        executablePath: '/Applications/Trae.app/Contents/MacOS/Electron',
        args: [
            projectPath
        ]
    });

    // 获取第一个窗口
    const window = await electronApp.firstWindow();

    // 等待 VSCode 加载完成
    await window.waitForLoadState('domcontentloaded');
    await window.waitForTimeout(10000); // 等待UI完全加载

    // 现在可以直接操作 DOM 了！

    // 打印所有元素的 data-testid 属性
    const elements = await window.$$('*');
    for (const element of elements) {
        const dataTestId = await element.getAttribute('data-testid');
        if (dataTestId) {
            console.log(`data-testid="${dataTestId}"`);
        }
    }

    // 新建任务 - 等待元素可见
    console.log('🔍 等待新建聊天按钮...');
    try {
        const newChat = await window.waitForSelector('[data-testid="ai-chat-create-new-session"]', {
            timeout: 10000
        });
        
        console.log('✅ 找到新建聊天按钮');
        
        // 检查元素状态
        const isVisible = await newChat.isVisible();
        const isEnabled = await newChat.isEnabled();
        const boundingBox = await newChat.boundingBox();
        
        console.log(`元素可见: ${isVisible}, 可点击: ${isEnabled}`);
        console.log(`元素位置和尺寸:`, boundingBox);
        
        // 获取元素的样式信息
        const styles = await newChat.evaluate(el => {
            const computed = window.getComputedStyle(el);
            return {
                display: computed.display,
                visibility: computed.visibility,
                opacity: computed.opacity,
                width: computed.width,
                height: computed.height
            };
        });
        console.log('元素样式:', styles);
        
        // 尝试滚动到元素位置
        await newChat.scrollIntoViewIfNeeded();
        console.log('✅ 已滚动到元素位置');
        
        // 等待一下
        await window.waitForTimeout(500);
        
        // 尝试点击（使用 force: true）
        await newChat.click({ force: true });
        console.log('✅ 已点击新建聊天按钮');
        
    } catch (error) {
        console.log('❌ 点击新建聊天按钮失败:', error.message);
        
        // 尝试使用 JavaScript 直接触发点击
        console.log('🔍 尝试使用 JavaScript 点击...');
        const clicked = await window.evaluate(() => {
            const elements = document.querySelectorAll('[data-testid="ai-chat-create-new-session"]');
            for (const el of elements) {
                if (el.offsetParent !== null) {
                    el.click();
                    return true;
                }
            }
            return false;
        });
        
        if (clicked) {
            console.log('✅ 已使用 JavaScript 点击按钮');
        } else {
            console.log('❌ JavaScript 点击也失败了');
        }
    }

    // 选择聊天输入框
    const chatInput = await window.$('.chat-input-v2-input-box-editable');
    if (chatInput) {
        await chatInput.click();
        await chatInput.fill('Hello world!');
        console.log('✅ 已输入文本到聊天框');
    } else {
        console.log('❌ 未找到聊天输入框');
    }

    // 点击发送按钮
    const sendButton = await window.$('.chat-input-v2-send-button');
    if (sendButton) {
        await sendButton.click();
        console.log('✅ 已点击发送按钮');
    } else {
        console.log('❌ 未找到发送按钮');
    }

    await window.waitForSelector('.icd-btn.copy-all', { timeout: 1000000 });
    console.log('✅ 内容生成完了');

    const copyBtn = await window.$('.icd-btn.copy-all');
    if (copyBtn) {
        await copyBtn.click();
        console.log('✅ 已点击复制按钮');
        // 获取剪切板内容并输出
        const clipboardText = await electronApp.evaluate(async ({ clipboard }) => {
            return await clipboard.readText();
        });
        console.log('📋 剪切板内容:', clipboardText);
    } else {
        console.log('❌ 未找到复制按钮');
    }


    // 保持窗口打开（调试用）
    // await electronApp.close();
}

main().catch(console.error);
