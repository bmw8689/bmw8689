"""舵机 MCP Server —— 翻译表:tool_call → 串口协议帧

支持飞特 FEETECH SCS 系列 TTL 半双工协议(55 55 帧头)。
若你的舵机是别的协议,只需改 PROTOCOL 区 + build_frame()。

运行:
  真实硬件:  python server.py                (需 SERVO_PORT 指向 USB-TTL 串口)
  模拟模式:  SERVO_SIMULATE=1 python server.py (无硬件,打印帧十六进制并模拟角度状态)

环境变量:
  SERVO_PORT      串口,如 COM3 / /dev/ttyUSB0 / /dev/ttyACM0(默认 COM3)
  SERVO_BAUD      波特率(默认 115200)
  SERVO_SIMULATE  =1 时不碰串口
"""

import os
import sys
import time

from mcp.server.fastmcp import FastMCP

# ---------------------------------------------------------------------------
# PROTOCOL 区 —— 按你手上舵机手册核对这几行,这是唯一的"厂商知识"所在
# 以下为飞特 SCS0009/SCS0109 TTL 协议(8N1,半双工)
# ---------------------------------------------------------------------------
BAUD_DEFAULT = 115200
ANGLE_MAX = float(os.environ.get("SERVO_ANGLE_MAX", "240"))  # SCS0009=240°,SCS0109=300°
POSITION_MIN, POSITION_MAX = 0, 4095                          # 0~4095 对应 0~ANGLE_MAX
REG_TORQUE_ENABLE = 0x28    # 扭矩使能开关
REG_GOAL_POSITION = 0x02A   # 目标位置,2 字节小端
REG_MOVING_SPEED = 0x02C    # 转动速度,2 字节小端(0 最快,慎用 0)
REG_PRESENT_POSITION = 0x038  # 当前位置,2 字节
CMD_PING, CMD_READ, CMD_WRITE = 0x01, 0x04, 0x05
SPEED_MIN, SPEED_MAX = 1, 1023      # 速度参数合法区间
TIMEOUT_S = 1.0                     # 单次动作最长执行时间,超时视为异常


def build_frame(sid: int, cmd: int, params: list[int]) -> bytes:
    """55 55 | ID | 指令 | 参数... | 校验和"""
    body = [sid, cmd, *params]
    checksum = (~sum(body) + 1) & 0xFF
    return bytes([0x55, 0x55, *body, checksum])


def build_write(sid: int, reg: int, values: list[int]) -> bytes:
    return build_frame(sid, CMD_WRITE, [reg, len(values), *values])


def build_read(sid: int, reg: int, n: int) -> bytes:
    return build_frame(sid, CMD_READ, [reg, n])


def deg_to_position(angle: float) -> int:
    return int(round(angle / ANGLE_MAX * POSITION_MAX))


def position_to_deg(pos: int) -> float:
    return round(pos / POSITION_MAX * ANGLE_MAX, 2)


def u16(v: int) -> list[int]:
    return [v & 0xFF, (v >> 8) & 0xFF]


# ---------------------------------------------------------------------------
# 硬件层:串口 or 模拟器,对上层暴露同样的 send()/recv()
# ---------------------------------------------------------------------------
class SerialLink:
    def __init__(self, port: str, baud: int):
        import serial  # 延迟导入,模拟模式不依赖

        self.ser = serial.Serial(port, baud, timeout=2)
        print(f"[link] 串口已打开 {port} @{baud}", file=sys.stderr)

    def transceive(self, frame: bytes, read_len: int = 0) -> bytes:
        # 半双工:清残留 → 发送 → 读回包
        self.ser.reset_input_buffer()
        self.ser.write(frame)
        self.ser.flush()
        if read_len == 0:
            return b""
        deadline = time.time() + 2
        buf = b""
        while len(buf) < read_len and time.time() < deadline:
            buf += self.ser.read(read_len - len(buf))
        return buf


class SimLink:
    """无硬件时的替身:记录帧、维护虚拟角度,让 MCP 链路可独立测试。"""

    def __init__(self):
        self.registers: dict[tuple[int, int], int] = {}  # (id, reg) -> value
        print("[link] 模拟模式,不发送真实信号", file=sys.stderr)

    def transceive(self, frame: bytes, read_len: int = 0) -> bytes:
        print(f"[sim] TX: {frame.hex(' ')}", file=sys.stderr)
        sid, cmd = frame[2], frame[3]
        if cmd == CMD_WRITE:
            reg, n = frame[4], frame[5]
            value = int.from_bytes(frame[6:6 + n], "little")
            self.registers[(sid, reg)] = value
            # 模拟运动到位:目标位置同步到当前位置
            if reg == REG_GOAL_POSITION:
                self.registers[(sid, REG_PRESENT_POSITION)] = value
        if cmd == CMD_PING:
            body = [sid, 0x00]
            return bytes([0x55, 0x55, *body, (~sum(body) + 1) & 0xFF])
        if cmd == CMD_READ:
            reg = frame[4]
            value = self.registers.get((sid, reg), 0)
            data = list(value.to_bytes(2, "little"))
            body = [sid, 0x00, *data]  # 回包含 1 字节错误码
            return bytes([0x55, 0x55, *body, (~sum(body) + 1) & 0xFF])
        return b""


# ---------------------------------------------------------------------------
# MCP 层:工具菜单,模型只能看见这一层
# ---------------------------------------------------------------------------
mcp = FastMCP("servo-ctl")

_link = None


def link():
    global _link
    if _link is None:
        if os.environ.get("SERVO_SIMULATE") == "1":
            _link = SimLink()
        else:
            _link = SerialLink(os.environ.get("SERVO_PORT", "COM3"),
                               int(os.environ.get("SERVO_BAUD", BAUD_DEFAULT)))
    return _link


@mcp.tool()
def ping(sid: int) -> str:
    """检测指定 ID 的舵机是否在线。sid: 舵机 ID(1~253)。"""
    if not 1 <= sid <= 253:
        return "参数错误:ID 须在 1~253"
    reply = link().transceive(build_frame(sid, CMD_PING, []), read_len=6)
    return f"舵机 {sid} 在线" if reply else f"舵机 {sid} 无响应,检查接线/供电/ID"


@mcp.tool()
def set_angle(sid: int, angle: float, speed: int = 300) -> str:
    """控制舵机转到指定角度。
    sid: 舵机 ID;angle: 目标角度(度),0~240(以实际型号为准);
    speed: 转动速度 1~1023,数值越小转得越快;用户催促(快点转、马上转)时用较小值如 80,
    动作演示/平稳场景用 300~600。"""
    if not 1 <= sid <= 253:
        return "参数错误:ID 须在 1~253"
    if not 0 <= angle <= ANGLE_MAX:
        return f"已拒绝:角度超出安全范围 0~{ANGLE_MAX}"
    if not SPEED_MIN <= speed <= SPEED_MAX:
        return f"参数错误:speed 须在 {SPEED_MIN}~{SPEED_MAX}"
    pos = deg_to_position(angle)
    link().transceive(build_write(sid, REG_TORQUE_ENABLE, [1]))
    link().transceive(build_write(sid, REG_MOVING_SPEED, u16(speed)))
    link().transceive(build_write(sid, REG_GOAL_POSITION, u16(pos)))
    return f"舵机 {sid} 已发送:转到 {angle}°(速度 {speed})"


@mcp.tool()
def read_angle(sid: int) -> str:
    """读取舵机当前角度(度)。用于确认动作是否到位。"""
    if not 1 <= sid <= 253:
        return "参数错误:ID 须在 1~253"
    reply = link().transceive(build_read(sid, REG_PRESENT_POSITION, 2), read_len=7)
    if len(reply) < 7:
        return f"舵机 {sid} 读取失败,无回包"
    pos = int.from_bytes(reply[4:6], "little")
    return f"舵机 {sid} 当前角度约 {position_to_deg(pos)}°"


@mcp.tool()
def stop(sid: int) -> str:
    """立即停止舵机运动(扭矩关闭)。任何时候用户说停下、停止,优先调用本工具。"""
    if not 1 <= sid <= 253:
        return "参数错误:ID 须在 1~253"
    link().transceive(build_write(sid, REG_TORQUE_ENABLE, [0]))
    return f"舵机 {sid} 扭矩已关闭(可手动掰动,需要再动作时会自动重新使能)"


if __name__ == "__main__":
    mcp.run(transport="stdio")
