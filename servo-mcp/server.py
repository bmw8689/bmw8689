"""舵机 MCP Server —— 翻译表:tool_call → 飞特 FT-SCS 串口协议帧

协议依据(用户实测工具 + 官方内存表核对,2026-12):
  帧格式   FF FF | ID | LEN | 指令 | 参数... | 校验(~(ID+LEN+指令+参数)&0xFF)
  指令     PING=1  READ=2(地址,长度)  WRITE=3(地址,数据...无长度字节)
  回包     FF FF | ID | LEN | 错误码 | 数据... | 校验
  字节序   2 字节寄存器为大端(高字节在前)
  位置     0~1023 对应 0~300°(SCS215/225)
  寄存器   40 扭矩开关 | 42 目标位置 | 44 运行时间 | 46 运行速度(步/秒)
           56 当前位置 | 58 当前速度 | 60 负载 | 62 电压(0.1V) | 63 温度(°C) | 66 移动标志
  默认波特率 1,000,000;ID 出厂默认 1

运行:
  真实硬件:  python server.py
  模拟模式:  SERVO_SIMULATE=1 python server.py
  HTTP 远程: SERVO_HTTP_PORT=8765 python server.py   (供云端 Trae 连接)

环境变量:
  SERVO_PORT      串口,如 COM5 / /dev/ttyUSB0(默认 COM3)
  SERVO_BAUD      波特率(默认 1000000)
  SERVO_ANGLE_MAX 角度量程(默认 300)
  SERVO_SIMULATE  =1 时不碰串口
  SERVO_HTTP_PORT 设置后以 Streamable HTTP 监听 0.0.0.0:PORT,否则 stdio
"""

import os
import sys
import time

from mcp.server.fastmcp import FastMCP

# ---------------------------------------------------------------------------
# PROTOCOL 区
# ---------------------------------------------------------------------------
ANGLE_MAX = float(os.environ.get("SERVO_ANGLE_MAX", "300"))
POSITION_MAX = 1023
CMD_PING, CMD_READ, CMD_WRITE = 1, 2, 3
REG_TORQUE, REG_GOAL_POS = 40, 42
REG_RUN_TIME, REG_RUN_SPEED = 44, 46
REG_PRESENT_POS, REG_PRESENT_SPEED, REG_LOAD = 56, 58, 60
REG_VOLTAGE, REG_TEMP, REG_MOVING = 62, 63, 66
SPEED_MIN, SPEED_MAX = 1, 1000          # 步/秒


def build_frame(sid: int, cmd: int, params: list[int] = ()) -> bytes:
    body = [sid, len(params) + 2, cmd, *params]
    return bytes([0xFF, 0xFF, *body, (~sum(body)) & 0xFF])


def write_reg(sid: int, addr: int, values: list[int]) -> bytes:
    return build_frame(sid, CMD_WRITE, [addr, *values])


def read_reg(sid: int, addr: int, n: int) -> bytes:
    return build_frame(sid, CMD_READ, [addr, n])


def word(v: int) -> list[int]:                 # 大端:高字节在前
    return [(v >> 8) & 0xFF, v & 0xFF]


def unword(hi: int, lo: int) -> int:
    return (hi << 8) | lo


def deg_to_pos(angle: float) -> int:
    return int(round(angle / ANGLE_MAX * POSITION_MAX))


def pos_to_deg(pos: int) -> float:
    return round(pos / POSITION_MAX * ANGLE_MAX, 2)


# ---------------------------------------------------------------------------
# 硬件层:transceive(frame) -> (收到回包?, 数据段 bytes)
# ---------------------------------------------------------------------------
class SerialLink:
    def __init__(self, port: str, baud: int):
        import serial
        self.ser = serial.Serial(port, baud, timeout=2)
        print(f"[link] 串口已打开 {port} @{baud}", file=sys.stderr)

    def transceive(self, frame: bytes):
        sid = frame[2]
        self.ser.reset_input_buffer()
        self.ser.write(frame)
        self.ser.flush()
        deadline = time.time() + 2
        buf = b""
        while time.time() < deadline:
            buf += self.ser.read(64)
            i = buf.find(b"\xff\xff")
            while i >= 0 and len(buf) - i >= 4:
                if buf[i + 2] != sid:
                    buf = buf[i + 2:]
                    i = buf.find(b"\xff\xff")
                    continue
                total = buf[i + 3] + 4
                if len(buf) - i < total:
                    break
                pkt = buf[i:i + total]
                buf = buf[i + total:]
                if len(pkt) >= 6 and (~sum(pkt[2:-1])) & 0xFF == pkt[-1] \
                        and pkt[4] != frame[4]:      # 过滤发送回显
                    return True, pkt[5:-1]
        return False, b""


class SimLink:
    """无硬件替身:维护虚拟寄存器,让 MCP 链路可独立测试。"""

    def __init__(self):
        self.regs: dict[tuple[int, int], int] = {}
        self.regs[(1, REG_VOLTAGE)] = 74
        self.regs[(1, REG_TEMP)] = 35
        print("[link] 模拟模式,不发送真实信号", file=sys.stderr)

    def transceive(self, frame: bytes):
        print(f"[sim] TX: {frame.hex(' ')}", file=sys.stderr)
        sid, cmd = frame[2], frame[4]
        params = list(frame[5:-1])
        if cmd == CMD_WRITE:
            addr, vals = params[0], params[1:]
            value = vals[0] if len(vals) == 1 else (vals[0] << 8) | vals[1]
            self.regs[(sid, addr)] = value
            if addr == REG_GOAL_POS:
                self.regs[(sid, REG_PRESENT_POS)] = value
                self.regs[(sid, REG_MOVING)] = 0
        elif cmd == CMD_READ:
            addr, n = params[0], params[1]
            v = self.regs.get((sid, addr), 0)
            return True, (bytes([v & 0xFF]) if n == 1 else bytes(word(v)))
        return True, b""


# ---------------------------------------------------------------------------
# MCP 层:模型只能看见这一层
# ---------------------------------------------------------------------------
mcp = FastMCP("servo-ctl", host="0.0.0.0")

_link = None


def link():
    global _link
    if _link is None:
        if os.environ.get("SERVO_SIMULATE") == "1":
            _link = SimLink()
        else:
            _link = SerialLink(os.environ.get("SERVO_PORT", "COM3"),
                               int(os.environ.get("SERVO_BAUD", "1000000")))
    return _link


def _check_sid(sid: int):
    if not 1 <= sid <= 253:
        return "参数错误:ID 须在 1~253"
    return None


@mcp.tool()
def ping(sid: int) -> str:
    """检测指定 ID 的舵机是否在线。sid: 舵机 ID,出厂默认 1。"""
    if err := _check_sid(sid):
        return err
    ok, _ = link().transceive(build_frame(sid, CMD_PING))
    return f"舵机 {sid} 在线" if ok else \
        f"舵机 {sid} 无响应:检查波特率(出厂 1000000)、接线、供电、ID"


@mcp.tool()
def set_angle(sid: int, angle: float, speed: int = 200) -> str:
    """控制舵机转到指定角度。
    sid: 舵机 ID;angle: 目标角度,0~300 度(150 附近为机械中位);
    speed: 转动速度,单位步/秒,范围 1~1000。用户催促(快点、马上)用 600~1000,
    普通动作用 200~400,平稳演示用 50~150。"""
    if err := _check_sid(sid):
        return err
    if not 0 <= angle <= ANGLE_MAX:
        return f"已拒绝:角度超出安全范围 0~{ANGLE_MAX}"
    if not SPEED_MIN <= speed <= SPEED_MAX:
        return f"参数错误:speed 须在 {SPEED_MIN}~{SPEED_MAX}"
    lk = link()
    lk.transceive(write_reg(sid, REG_TORQUE, [1]))
    lk.transceive(write_reg(sid, REG_RUN_SPEED, word(speed)))
    lk.transceive(write_reg(sid, REG_RUN_TIME, word(0)))
    ok, _ = lk.transceive(write_reg(sid, REG_GOAL_POS, word(deg_to_pos(angle))))
    if not ok:
        return f"舵机 {sid} 无响应,检查波特率/接线/供电"
    return f"舵机 {sid} 已转到指令:目标 {angle}°(位置 {deg_to_pos(angle)}/{POSITION_MAX},速度 {speed} 步/秒)"


@mcp.tool()
def read_angle(sid: int) -> str:
    """读取舵机当前角度(度)与是否仍在运动。用于确认动作到位。"""
    if err := _check_sid(sid):
        return err
    lk = link()
    ok, data = lk.transceive(read_reg(sid, REG_PRESENT_POS, 2))
    if not ok or len(data) < 2:
        return f"舵机 {sid} 读取失败,无回包"
    _, mv = lk.transceive(read_reg(sid, REG_MOVING, 1))
    pos = unword(data[0], data[1])
    state = "运动中" if (mv and mv[0]) else "已到位"
    return f"舵机 {sid} 当前约 {pos_to_deg(pos)}°({pos}/{POSITION_MAX} 步),{state}"


@mcp.tool()
def get_status(sid: int) -> str:
    """读取舵机健康状态:电压、温度、当前速度。用于巡检或异常排查。"""
    if err := _check_sid(sid):
        return err
    lk = link()
    ok_s, spd = lk.transceive(read_reg(sid, REG_PRESENT_SPEED, 2))
    ok_v, volt = lk.transceive(read_reg(sid, REG_VOLTAGE, 1))
    ok_t, temp = lk.transceive(read_reg(sid, REG_TEMP, 1))
    if not (ok_s and ok_v and ok_t):
        return f"舵机 {sid} 状态读取失败"
    v, t = volt[0] / 10, temp[0]
    warn = ""
    if v < 4.5:
        warn += " ⚠电压偏低"
    if t > 65:
        warn += " ⚠温度偏高"
    return f"舵机 {sid}:电压 {v}V,温度 {t}°C,速度 {unword(spd[0], spd[1])} 步/秒{warn}"


@mcp.tool()
def stop(sid: int) -> str:
    """立即停止舵机(关闭扭矩,可手动掰动)。用户说停下/停止时优先调用;再次 set_angle 会自动重新使能扭矩。"""
    if err := _check_sid(sid):
        return err
    link().transceive(write_reg(sid, REG_TORQUE, [0]))
    return f"舵机 {sid} 扭矩已关闭"


if __name__ == "__main__":
    http_port = os.environ.get("SERVO_HTTP_PORT")
    if http_port:
        mcp.settings.port = int(http_port)
        mcp.run(transport="streamable-http")
    else:
        mcp.run(transport="stdio")
