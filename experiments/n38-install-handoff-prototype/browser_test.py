"""Optional Chromium acceptance and screenshot for the loopback demo."""
import os
from pathlib import Path
import subprocess
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from playwright.sync_api import expect, sync_playwright


def run():
    server = subprocess.Popen(["node", "serve.mjs", "0"], cwd=Path(__file__).parent,
                              stdout=subprocess.PIPE, text=True)
    try:
        origin = server.stdout.readline().strip()
        assert origin.startswith("http://127.0.0.1:")
        with urlopen(origin) as response:
            assert "connect-src 'none'" in response.headers["Content-Security-Policy"]
            assert "form-action 'none'" in response.headers["Content-Security-Policy"]
        try:
            urlopen(Request(origin, headers={"Host": "foreign.invalid"}))
            raise AssertionError("foreign Host must not serve management")
        except HTTPError as error:
            assert error.code == 403

        with sync_playwright() as p:
            chromium = p.chromium.launch(executable_path=os.getenv("N38_CHROMIUM", "/usr/bin/chromium"),
                                         args=["--no-sandbox", "--disable-dev-shm-usage"])
            page = chromium.new_page(viewport={"width": 1152, "height": 1120}, device_scale_factor=1)
            outbound = []
            errors = []
            page.on("pageerror", lambda exc: errors.append(str(exc)))

            def fence(route):
                if route.request.url.startswith(origin + "/"):
                    route.continue_()
                else:
                    outbound.append(route.request.url)
                    route.abort()

            page.route("**/*", fence)
            loc = page.locator
            page.goto(origin)
            expect(loc(".badge")).to_have_text("演示 · 未连接真实公网")
            expect(loc("input[value=bought]")).to_be_checked()
            expect(loc("#byo-form")).to_be_hidden()
            expect(loc("#grant")).to_be_disabled()
            if os.getenv("N38_SCREENSHOTS"):
                page.screenshot(path=str(Path(os.environ["N38_SCREENSHOTS"]) / "n38-welcome.png"), full_page=True)

            loc("#code").fill("INVALID-DEMO")
            loc("#activate").click()
            expect(loc("#message")).to_contain_text("无效")
            expect(loc("#device-state")).to_have_text("未绑定")
            loc("#code").fill("ALINK-DEMO-7K2Q")
            loc("#activate").click()
            expect(loc("#code")).to_have_value("")
            expect(loc("#device-state")).to_have_text("设备已绑定")
            expect(loc("#tunnel-state")).to_have_text("未上线")
            expect(loc("#mcp-state")).to_have_text("未验证")
            expect(loc("#endpoint")).to_be_hidden()
            expect(loc("#activate")).to_be_disabled()
            loc("#simulate-online").click()
            expect(loc("#tunnel-state")).to_have_text("隧道在线")
            expect(loc("#simulate-probe")).to_be_disabled()
            expect(loc("#endpoint")).to_be_hidden()
            expect(loc(".permission")).to_have_text("仅可读取")
            loc("#grant").click()
            expect(loc("#access-note")).to_contain_text("仅可读取工作资料")
            loc("#simulate-probe-fail").click()
            expect(loc("#mcp-state")).to_have_text("检查失败")
            expect(loc("#tunnel-state")).to_have_text("隧道在线")
            expect(loc("#endpoint")).to_be_hidden()
            loc("#simulate-probe").click()
            expect(loc("#mcp-state")).to_have_text("MCP 可达")
            expect(loc("#mcp-address")).to_be_visible()
            expect(loc("#mcp-address")).to_have_text(
                "https://d-0000000000000000000000000000a038.connect.alink.invalid/mcp")
            if os.getenv("N38_SCREENSHOTS"):
                page.screenshot(path=str(Path(os.environ["N38_SCREENSHOTS"]) / "n38-purchase-proof.png"), full_page=True)
            loc("#grant").click()
            expect(loc("#endpoint")).to_be_hidden()
            expect(loc("#mcp-state")).to_have_text("未验证")
            loc("#grant").click()
            loc("#simulate-probe").click()
            loc("#simulate-offline").click()
            expect(loc("#tunnel-state")).to_have_text("已掉线")
            expect(loc("#mcp-state")).to_have_text("未验证")
            expect(loc("#endpoint")).to_be_hidden()
            expect(loc("#simulate-probe")).to_be_disabled()

            loc("#reset").click()
            page.set_viewport_size({"width": 390, "height": 844})
            loc("input[value=byo]").check()
            expect(loc("#bought-form")).to_be_hidden()
            expect(loc("#byo-form")).to_be_visible()
            if os.getenv("N38_SCREENSHOTS"):
                page.screenshot(path=str(Path(os.environ["N38_SCREENSHOTS"]) / "n38-byo-mobile.png"), full_page=True)
            loc("#hostname").fill("should-not-be-public.example")
            loc("#credential").fill("DEMO-OWN-TUNNEL")
            loc("#save-byo").click()
            expect(loc("#message")).to_contain_text("只接受")
            expect(loc("#credential")).to_have_value("")
            loc("#hostname").fill("my-link.invalid")
            loc("#credential").fill("DEMO-OWN-TUNNEL")
            loc("#save-byo").click()
            expect(loc("#device-state")).to_have_text("设备已绑定")
            expect(loc("#credential")).to_have_value("")
            expect(loc("#endpoint")).to_be_hidden()
            assert page.evaluate("document.documentElement.scrollWidth <= window.innerWidth")
            assert page.evaluate("localStorage.length + sessionStorage.length") == 0
            assert not outbound, outbound
            assert not errors, errors
            chromium.close()
        print("PASS: purchased, failed probe, revoke, disconnect, separate BYO, narrow layout and loopback/CSP guards")
    finally:
        server.terminate()
        server.wait(timeout=5)


if __name__ == "__main__":
    run()
