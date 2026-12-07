const { clampPosition, defaults } = require('./config.cjs');
const clamp = (value, min, max) => Math.round(Math.max(min, Math.min(value, Math.max(min, max))));
const canvasGutter = 260;

/** 全部使用 Electron 的 DIP 坐标；头像可以贴边，透明画布始终留在工作区内。 */
function petPlacement(point, scale, area, legacyPosition, dialogueWidth = defaults.dialogueWidth) {
  const width = Math.min(area.width, Math.round((Math.max(defaults.dialogueWidth, dialogueWidth) + canvasGutter) * scale));
  const height = Math.min(area.height, Math.round(720 * scale));
  const avatarWidth = Math.min(width, Math.round(238 * scale));
  const avatarHeight = Math.min(height, Math.round(270 * scale));
  const legacyWidth = Math.min(width, Math.round((defaults.dialogueWidth + canvasGutter) * scale));
  const old = clampPosition(legacyPosition, { width: legacyWidth, height }, area);
  const position = {
    x: clamp(point?.x ?? old.x + legacyWidth - avatarWidth, area.x, area.x + area.width - avatarWidth),
    y: clamp(point?.y ?? old.y + height - avatarHeight, area.y, area.y + area.height - avatarHeight),
  };
  const leftSpace = position.x - area.x;
  const rightSpace = area.x + area.width - position.x - avatarWidth;
  const needsRight = leftSpace < (dialogueWidth + 22) * scale && rightSpace > leftSpace;
  const bounds = {
    x: clamp(needsRight ? position.x : position.x + avatarWidth - width, area.x, area.x + area.width - width),
    y: clamp(position.y + avatarHeight - height, area.y, area.y + area.height - height),
    width, height,
  };
  return {
    bounds, position,
    avatar: { x: position.x - bounds.x, y: position.y - bounds.y, width: avatarWidth, height: avatarHeight },
  };
}

/** 始终相对于按下时的头像及鼠标坐标，窗口移动或边缘限制不会累计进下一帧。 */
function dragAvatar(start, cursor) {
  return {
    x: start.avatar.x + cursor.x - start.pointer.x,
    y: start.avatar.y + cursor.y - start.pointer.y,
  };
}
module.exports = { petPlacement, dragAvatar };
