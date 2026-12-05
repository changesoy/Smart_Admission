/**
 * interactionService.js - 联系方式与本机记录服务
 *
 * ⚠️ 修改前必读: CONTRIBUTING.md
 *
 * 功能: 渲染联系信息卡片,提供本机记录表单(含字数统计和分类选择),
 *       记录仅持久化到当前浏览器的 localStorage,支持 Toast 提示。
 *
 * 关键接口:
 *   init(data) - 初始化,接收完整数据对象(使用 data.contacts)
 *
 * 数据格式:
 *   contact = { type, name, phone, email, address, hours, note }
 *   message = { id, name, category, content, createdAt }
 */
import RenderService from "./render.js";

const InteractionService = (() => {
  const STORAGE_KEY = "sa_messages_v1";
  let _contacts = [];

  /** 初始化:渲染联系卡片、绑定本机记录表单、渲染记录列表 */
  const init = (data) => {
    _contacts = data.contacts || [];
    renderContacts();
    bindMessageForm();
    renderMessages();
  };

  /** 渲染联系信息卡片列表 */
  const renderContacts = () => {
    const el = document.getElementById("contactList");
    if (!el) return;

    if (!_contacts.length) {
      el.innerHTML = `<div class="text-muted small">暂无联系信息</div>`;
      return;
    }

    let html = "";
    const safe = RenderService.safeText;
    _contacts.forEach((c) => {
      html += `<div class="contact-card">`;
      html +=
        `<div class="contact-card-header">` +
        `<span class="contact-type-tag">${safe(c.type)}</span>` +
        `<span class="contact-name">${safe(c.name)}</span>` +
        `</div>`;
      if (c.phone)
        html += `<div class="contact-row"><i class="bi bi-telephone"></i>${safe(c.phone)}</div>`;
      if (c.email)
        html += `<div class="contact-row"><i class="bi bi-envelope"></i>${safe(c.email)}</div>`;
      if (c.address)
        html += `<div class="contact-row"><i class="bi bi-geo-alt"></i>${safe(c.address)}</div>`;
      if (c.hours)
        html += `<div class="contact-row"><i class="bi bi-clock"></i>${safe(c.hours)}</div>`;
      if (c.note)
        html += `<div class="contact-note small text-muted">${safe(c.note)}</div>`;
      html += `</div>`;
    });
    el.innerHTML = html;
  };

  /** 绑定本机记录表单:字数统计、保存按钮,写入 localStorage */
  const bindMessageForm = () => {
    const content = document.getElementById("msgContent");
    const counter = document.querySelector(".contact-message-counter");
    const submitBtn = document.getElementById("msgSubmitBtn");

    if (content && counter) {
      content.addEventListener("input", () => {
        counter.textContent = `${content.value.length}/200`;
      });
    }

    if (submitBtn) {
      submitBtn.addEventListener("click", () => {
        const name =
          (document.getElementById("msgName").value || "").trim() || "匿名";
        const category = document.getElementById("msgCategory").value;
        const contentText = (
          document.getElementById("msgContent").value || ""
        ).trim();

        if (!contentText) {
          alert("请先填写记录内容");
          return;
        }

        const msg = {
          id: Date.now(),
          name,
          category,
          content: contentText,
          createdAt: new Date().toLocaleString("zh-CN"),
        };

        const list = loadMessages();
        list.unshift(msg);
        if (!saveMessages(list)) {
          showToast("保存失败：浏览器可能禁止本地存储");
          return;
        }

        document.getElementById("msgName").value = "";
        document.getElementById("msgContent").value = "";
        counter.textContent = "0/200";

        renderMessages();

        showToast("已保存到本机");
      });
    }
  };

  /** 渲染本机记录列表,从 localStorage 读取 */
  const renderMessages = () => {
    const el = document.getElementById("messageList");
    if (!el) return;

    const list = loadMessages();
    if (!list.length) {
      el.innerHTML =
        `<div class="contact-message-empty">` +
        `<i class="bi bi-inbox"></i><div>暂无本机记录</div>` +
        `</div>`;
      return;
    }

    const safe = RenderService.safeText;
    let html = "";
    list.forEach((m) => {
      html +=
        `<div class="contact-message-item">` +
        `<div class="contact-message-meta">` +
        `<span class="contact-message-name">${safe(m.name)}</span>` +
        `<span class="contact-message-cat">${safe(m.category)}</span>` +
        `<span class="contact-message-time">${safe(m.createdAt)}</span>` +
        `</div>` +
        `<div class="contact-message-content">${safe(m.content)}</div>` +
        `</div>`;
    });
    el.innerHTML = html;
  };

  /** 从 localStorage 加载本机记录,解析失败返回空数组 */
  const loadMessages = () => {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      return raw ? JSON.parse(raw) : [];
    } catch {
      return [];
    }
  };

  /** 将本机记录保存到 localStorage,成功返回 true,失败返回 false */
  const saveMessages = (list) => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(list));
      return true;
    } catch (e) {
      console.warn("localStorage 保存失败", e);
      return false;
    }
  };

  /** 显示 Toast 提示,2.2秒后自动消失 */
  const showToast = (msg) => {
    const toast = document.createElement("div");
    toast.className = "sa-toast";
    toast.textContent = msg;
    document.body.appendChild(toast);
    setTimeout(() => {
      toast.classList.add("sa-toast-show");
    }, 10);
    setTimeout(() => {
      toast.classList.remove("sa-toast-show");
      setTimeout(() => {
        toast.remove();
      }, 300);
    }, 2200);
  };

  /** 公共接口 */
  return { init };
})();

export default InteractionService;
