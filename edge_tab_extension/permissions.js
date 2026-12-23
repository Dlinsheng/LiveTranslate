// LiveTranslate Edge Tab Audio — 独立权限授权页面脚本
// 仅在普通扩展标签页中请求麦克风权限以解锁 output 设备名称，随后立即关闭临时音频轨道。

const grantBtn = document.getElementById("grantBtn");
const closeBtn = document.getElementById("closeBtn");
const resultEl = document.getElementById("result");
const deviceListEl = document.getElementById("deviceList");

function showResult(text, ok) {
  resultEl.textContent = text;
  resultEl.className = ok ? "ok" : "err";
}

function renderDevices(outputs) {
  deviceListEl.innerHTML = "";
  if (!outputs.length) {
    deviceListEl.style.display = "none";
    return;
  }
  outputs.forEach((d) => {
    const li = document.createElement("li");
    li.textContent = d.label;
    deviceListEl.appendChild(li);
  });
  deviceListEl.style.display = "block";
}

function describeMediaError(err) {
  const name = err && err.name ? err.name : "";
  if (name === "NotAllowedError" || name === "PermissionDeniedError") {
    return "权限被拒绝。请在浏览器地址栏左侧权限图标或系统麦克风设置中允许本扩展访问后重试。未授权时仍可正常使用「跟随系统默认设备」。";
  }
  if (name === "NotFoundError" || name === "DevicesNotFoundError") {
    return "未检测到可用的麦克风设备。浏览器要求至少存在一个音频输入设备才能解锁输出设备名称。你仍可关闭本页并继续使用「跟随系统默认设备」。";
  }
  if (name === "NotReadableError" || name === "TrackStartError") {
    return "麦克风设备正被其他程序占用或驱动异常。请暂时关闭占用程序后重试，或继续使用「跟随系统默认设备」。";
  }
  return "授权失败（" + (name || "未知错误") + "）：" + (err && err.message ? err.message : String(err));
}

async function requestPermission() {
  grantBtn.disabled = true;
  deviceListEl.style.display = "none";
  deviceListEl.innerHTML = "";

  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    showResult("当前浏览器环境不支持请求媒体权限，请继续使用「跟随系统默认设备」。", false);
    grantBtn.disabled = false;
    return;
  }

  let stream = null;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch (err) {
    showResult(describeMediaError(err), false);
    grantBtn.disabled = false;
    return;
  } finally {
    if (stream) {
      stream.getTracks().forEach((track) => {
        try {
          track.stop();
        } catch (e) {
          // 忽略轨道关闭错误
        }
      });
    }
  }

  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const outputs = devices.filter(
      (d) => d.kind === "audiooutput" && d.deviceId !== "default" && d.label
    );
    renderDevices(outputs);
    if (outputs.length > 0) {
      showResult(
        "授权成功，临时音频轨道已立即关闭，共读取到 " +
          outputs.length +
          " 个输出设备。\n你现在可以关闭此标签页，然后重新打开扩展弹窗选择输出设备。",
        true
      );
    } else {
      showResult(
        "已获得麦克风权限并立即关闭临时音频轨道，但当前未检测到额外的命名输出设备。\n你可以关闭此标签页，并继续使用「跟随系统默认设备」。",
        true
      );
    }
  } catch (err) {
    showResult(
      "已获得麦克风权限（临时音频轨道已关闭），但读取设备列表时出错：" + (err && err.message ? err.message : String(err)),
      false
    );
  } finally {
    grantBtn.disabled = false;
  }
}

grantBtn.addEventListener("click", requestPermission);
closeBtn.addEventListener("click", () => {
  window.close();
});
