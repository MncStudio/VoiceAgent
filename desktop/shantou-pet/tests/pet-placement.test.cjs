const { test } = require('node:test');
const assert = require('node:assert/strict');
const { petPlacement, dragAvatar } = require('../app/pet-placement.cjs');

const primary = { x: 0, y: 0, width: 1920, height: 1040 };
const inside = (rect, area) => {
  assert.ok(rect.x >= area.x && rect.y >= area.y);
  assert.ok(rect.x + rect.width <= area.x + area.width);
  assert.ok(rect.y + rect.height <= area.y + area.height);
};
test('沿用旧版保存位置时，头像仍在同一个全局坐标', () => {
  const next = petPlacement(null, 1, primary, { x: 100, y: 200 });
  assert.deepEqual(next.bounds, { x: 100, y: 200, width: 1060, height: 720 });
  assert.deepEqual(next.position, { x: 922, y: 650 });
  assert.deepEqual(petPlacement(null, 1, primary, { x: 100, y: 200 }, 1440).position, next.position);
});
test('加宽弹窗时画布向有空间的一侧扩展，头像坐标固定', () => {
  const area = { x: -1920, y: 100, width: 1920, height: 1040 };
  for (const x of [-1918, -1600, -248]) {
    const point = { x, y: 270 };
    const layout = petPlacement(point, 1, area, null, 1440);
    inside(layout.bounds, area);
    assert.deepEqual(layout.position, point);
    assert.equal(layout.bounds.width, 1700);
    if (x === -1600) assert.equal(layout.bounds.x + layout.bounds.width, 0);
  }
  const narrow = { x: 0, y: 0, width: 1024, height: 768 };
  const layout = petPlacement({ x: 0, y: 0 }, 1.5, narrow, null, 1440);
  inside(layout.bounds, narrow);
  assert.equal(layout.bounds.width, narrow.width);
});
for (const scale of [0.8, 1, 1.25, 1.5]) {
  test(`${scale} 倍头像可到四个边角，透明画布不越出工作区`, () => {
    for (const area of [primary, { x: -1536, y: -200, width: 1536, height: 824 }, { x: 1920, y: 100, width: 1280, height: 760 }]) {
      for (const point of [
        { x: area.x, y: area.y }, { x: area.x + area.width, y: area.y },
        { x: area.x, y: area.y + area.height }, { x: area.x + area.width, y: area.y + area.height },
      ]) {
        const layout = petPlacement(point, scale, area);
        inside(layout.bounds, area);
        inside({ ...layout.position, width: layout.avatar.width, height: layout.avatar.height }, area);
        inside(layout.avatar, { x: 0, y: 0, width: layout.bounds.width, height: layout.bounds.height });
        const restored = petPlacement(layout.position, scale, area);
        assert.deepEqual(restored, layout, '松手、重新显示和重启均不能再推回下面');
        if (point.y === area.y) assert.equal(layout.position.y, area.y);
      }
    }
  });
}
test('贴顶连续拖动 20 次，窗口重排不会被累计成向下漂移', () => {
  let point = { x: 1600, y: 600 };
  for (let i = 0; i < 20; i++) {
    const start = { avatar: point, pointer: { x: point.x + 100, y: point.y + 70 } };
    const requested = dragAvatar(start, { x: start.pointer.x, y: 0 });
    const next = petPlacement(requested, 1, primary);
    assert.equal(next.position.y, 0);
    point = next.position;
    assert.equal(petPlacement(point, 1, primary).position.y, 0);
  }
});
test('同一帧重复鼠标消息不累加；跨显示器只按 DIP 差值移动一次', () => {
  const start = { avatar: { x: 1650, y: 400 }, pointer: { x: 1700, y: 450 } };
  const pointer = { x: 2050, y: 250 };
  assert.deepEqual(dragAvatar(start, pointer), { x: 2000, y: 200 });
  assert.deepEqual(dragAvatar(start, pointer), dragAvatar(start, pointer));
  const area = { x: 1920, y: 0, width: 1536, height: 864 };
  const next = petPlacement(dragAvatar(start, pointer), 1.25, area);
  assert.deepEqual(next.position, { x: 2000, y: 200 });
});
