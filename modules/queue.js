// ── SillyImage Lab 生图排队 ──
import { slLog } from './log.js';
import { settings, getSTContext, getActiveMode, isEnglishMode } from './settings.js';
import { setImageActionState, showGeneratedImage } from './render.js';
import { generateImage, recoverComfyImage } from './comfyui.js';
import { cleanPromptForMode } from './text-utils.js';
import { getChatId } from './archive.js';
import { galleryAdd } from './gallery.js';

var imageQueue = [];
var queueRunning = false;
const pendingBlocks = new Map();
const cancelledAutoBlocks = new Set();
// Failed submissions survive card redraws for this page session.
const failedImages = new Map();
let activeTask;

function liveButton(task) {
    if (!task.btn || !task.blockId || task.btn[0]?.isConnected) return task.btn;
    const live = Array.from(task.btn[0]?.ownerDocument.querySelectorAll('.sl_img_btn') || []).find(n => n.dataset.slid === task.blockId);
    if (live) task.btn = jQuery(live);
    return task.btn;
}
function resetButton(task) {
    const btn = liveButton(task);
    if (btn?.[0]) setImageActionState(btn[0], failedImages.has(task.failureKey) ? 'error' : undefined);
}
function cancelTask(task) {
    if (task.cancelled) return;
    task.cancelled = true;
    if (task.blockId) cancelledAutoBlocks.add(task.blockId);
    task.controller?.abort();
    resetButton(task);
    if (task.blockId) pendingBlocks.delete(task.blockId);
    try { task.custom?.onFail?.(new DOMException('已取消排图', 'AbortError')); } catch (e) { slLog('取消回调失败: ' + e.message); }
}

async function processImageQueue() {
    if (queueRunning || !imageQueue.length) return;
    queueRunning = true;
    var task = imageQueue.shift();
    activeTask = task; task.controller = new AbortController();
    liveButton(task);
    if (!task.custom && (settings.pluginOn === false || (task.isCurrent ? !task.isCurrent() : !task.btn?.[0]?.isConnected))) {
        pendingBlocks.delete(task.blockId);
        queueRunning = false; activeTask = null;
        return processImageQueue();
    }
    slLog('排队处理:', task.id, '剩余:', imageQueue.length);
    let submission = task.previousSubmission;
    try {
        const signal = task.controller.signal;
        let result = submission && await recoverComfyImage(submission, signal);
        if (result) slLog('已从 ComfyUI 取回原图:', task.id);
        if (!result) {
            if (submission) slLog('ComfyUI 原图不可获取，重新提交:', task.id);
            let prompt = task.prompt;
            if (!task.promptIsFinal && isEnglishMode(task.mode)) prompt = cleanPromptForMode(prompt, task.mode) || prompt;
            result = await generateImage(task.workflow, prompt, { signal, mode: task.mode, promptIsFinal: task.promptIsFinal,
                onSubmit: job => { submission = job; } });
        }
        if (task.cancelled) return;
        galleryAdd(result.url, {
            kind: task.custom ? 'portrait' : 'chat',
            scene: task.scene || (task.custom ? String(task.id || '').replace(/^portrait_/, '立绘_') : ''),
            chatKey: task.chatKey,
            blockId: task.blockId,
        });
        // A message may be redrawn during generation. Update the live button for
        // this exact block ID, never another image with the same prompt.
        liveButton(task);
        if (task.custom) {
            // [Fix] 通用任务（如生成立绘）：由调用方回调处理结果
            task.custom.onSuccess(result);
            slLog('排队完成(任务):', task.id);
        } else if (task.btn?.[0]?.isConnected) {
            showGeneratedImage(task.btn[0], result.url);
            getSTContext().saveMetadataDebounced && getSTContext().saveMetadataDebounced();
            // 重新绑定点击，恢复按钮功能
            slLog('排队完成:', task.id);
        }
        failedImages.delete(task.failureKey);
    } catch (e) {
        if (task.cancelled) return;
        if (task.custom) {
            if (task.custom.onFail) task.custom.onFail(e);
            slLog('排队失败(任务):', task.id, e.message);
        } else {
            if (task.failureKey) {
                failedImages.delete(task.failureKey);
                failedImages.set(task.failureKey, submission);
                if (failedImages.size > 256) failedImages.delete(failedImages.keys().next().value);
            }
            const btn = liveButton(task);
            if (btn?.[0]) setImageActionState(btn[0], 'error');
            slLog('排队失败:', task.id, e.message);
        }
    } finally {
        if (pendingBlocks.get(task.blockId) === task) pendingBlocks.delete(task.blockId);
        queueRunning = false; activeTask = null;
        void processImageQueue();
    }
}

export function enqueueChatImage({ btn, blockId, prompt, mode, scene, chatKey = getChatId(), isCurrent }, automatic = false) {
    const failureKey = blockId && JSON.stringify([chatKey, blockId]);
    if (automatic && blockId && (cancelledAutoBlocks.has(blockId) || failedImages.has(failureKey))) return false;
    if (blockId && pendingBlocks.has(blockId)) {
        if (btn?.[0]) resumeImageButton(btn[0]);
        return false;
    }
    if (blockId) cancelledAutoBlocks.delete(blockId);
    const id = 'g_' + Date.now() + '_' + Math.random().toString(36).slice(2, 5);
    const previousSubmission = btn?.[0]?.dataset.slState === 'error' ? failedImages.get(failureKey) : undefined;
    if (btn?.[0]) setImageActionState(btn[0], 'queued');
    const task = { id, btn, blockId, prompt, mode, workflow: settings.cWf, scene, chatKey, isCurrent, failureKey, previousSubmission };
    if (blockId) pendingBlocks.set(blockId, task);
    imageQueue.push(task);
    slLog('入队:', id, '队列长度:', imageQueue.length);
    void processImageQueue();
    return true;
}

export function enqueueGen(btn, prompt, { automatic = false } = {}) {
    return enqueueChatImage({ btn, prompt, blockId: btn.attr('data-slid'),
        mode: btn.attr('data-sl-mode') || getActiveMode(),
        scene: btn.closest('.sl_img_block').attr('title') || '' }, automatic);
}

// [Fix] 通用排队任务（立绘等非聊天图按钮的生成）：与聊天图共用同一队列，串行打 ComfyUI
export function enqueueTask(id, prompt, onSuccess, onFail, { promptIsFinal = false } = {}) {
    imageQueue.push({ id, prompt, mode: getActiveMode(), workflow: settings.cWf, custom: { onSuccess, onFail }, chatKey: getChatId(), promptIsFinal });
    slLog('入队(任务):', id, '队列长度:', imageQueue.length);
    processImageQueue();
}

export function isImagePending(blockId) { return pendingBlocks.has(blockId); }

export function resumeImageButton(button) {
    const blockId = button.dataset.slid;
    const task = pendingBlocks.get(blockId);
    if (!task) {
        if (failedImages.has(JSON.stringify([getChatId(), blockId]))) setImageActionState(button, 'error');
        return;
    }
    task.btn = jQuery(button);
    if (button.dataset.slState !== 'queued') setImageActionState(button, 'queued');
}

export function getQueueLength() {
    return imageQueue.length;
}

export function getQueueStatus() { return { queued: imageQueue.length, running: !!activeTask && !activeTask.cancelled }; }

export function clearQueue() {
    const tasks = imageQueue;
    imageQueue = [];
    if (activeTask && !activeTask.cancelled) tasks.unshift(activeTask);
    for (const task of tasks) cancelTask(task);
    slLog('已取消全部排图: ' + tasks.length);
    return tasks.length;
}
