// Console helper linked to the active VanGogh build. No patient data on stdout.
#include <windows.h>
#include <cstdio>
#include <cstdlib>
#include <cstring>

namespace {
HKEY privateRoot = nullptr;
wchar_t privatePath[160] = {};

void releaseRegistry() {
  RegOverridePredefKey(HKEY_CURRENT_USER, nullptr);
  RegCloseKey(privateRoot);
  RegDeleteTreeW(HKEY_CURRENT_USER, privatePath);
}

void __cdecl isolateRegistry() {
  swprintf_s(privatePath, L"Software\\CodexTests\\DashboardProtocol_%lu_%llu",
             GetCurrentProcessId(), GetTickCount64());
  DWORD disposition = 0;
  if (RegCreateKeyExW(HKEY_CURRENT_USER, privatePath, 0, nullptr, REG_OPTION_VOLATILE,
                      KEY_ALL_ACCESS, nullptr, &privateRoot, &disposition) != ERROR_SUCCESS ||
      disposition != REG_CREATED_NEW_KEY)
    ExitProcess(91);
  if (RegOverridePredefKey(HKEY_CURRENT_USER, privateRoot) != ERROR_SUCCESS) {
    releaseRegistry();
    ExitProcess(92);
  }
  std::atexit(releaseRegistry);
}
}

// Product static initializers must see an isolated HKCU.
#pragma section(".CRT$XCT", read)
extern "C" __declspec(allocate(".CRT$XCT")) void (__cdecl *meshRegistryIsolation)() = isolateRegistry;
#pragma comment(linker, "/include:meshRegistryIsolation")

#include "RegisterVersions.h"
#include "DataCenter/AutoFileReader.h"
#include "Scan/svScanProtocolUtils.h"
#include "Scan/svTaggedScanProtocol.h"
#include <QCoreApplication>
#include <QDir>
#include <QFile>
#include <QFileInfo>
#include <QJsonDocument>
#include <QJsonObject>
#include <QTextStream>

extern "C" bool mi_is_redirected();

int main(int argc, char *argv[]) {
  if (!privateRoot || !mi_is_redirected()) return 94;
  QCoreApplication app(argc, argv);
  Register::init();
  if (argc == 2 && !std::strcmp(argv[1], "--self-test")) {
    if (Register::isFDA() && Register::buildArea() == kUSA) std::puts("reader=USA");
    else if (Register::isNormal() && Register::buildArea() == kCN) std::puts("reader=CN");
    else return 95;
    return 0;
  }
  if (argc != 1) return 96;
  // Check against the operator's local binding independently of the paths on stdin.
  const QString local = QDir::fromNativeSeparators(qEnvironmentVariable("LOCALAPPDATA"));
  if (!QDir::isAbsolutePath(local) || local.startsWith("//")) return 90;
  QFile binding(local + "/MyDashboard/oct-host.json");
  if (!binding.open(QIODevice::ReadOnly) || binding.size() > 65536) return 90;
  const auto config = QJsonDocument::fromJson(binding.readAll()).object();
  const QString root = QDir::fromNativeSeparators(config.value("captureRoot").toString());
  const QFileInfo directory(root);
  if (config.value("schemaVersion").toInt() != 1 || root.size() < 4 || root.mid(1, 2) != ":/" ||
      !directory.isDir() || directory.canonicalFilePath().compare(root, Qt::CaseInsensitive) != 0) return 90;
  const QString prefix = root + "/";
  QTextStream paths(stdin);
  paths.setCodec("UTF-8");
  int n = 0;
  while (!paths.atEnd()) {
    const QString canonical = QFileInfo(paths.readLine()).canonicalFilePath();
    if (!canonical.startsWith(prefix, Qt::CaseInsensitive) ||
        !canonical.endsWith(".encg", Qt::CaseInsensitive)) return 90;
    AutoFileReader reader;
    sv::TaggedScanProtocol protocol;
    const char *kind = "unknown";
    if (reader.read(canonical) && reader.getTaggedScanProtocol(protocol)) {
      const auto pattern = protocol.getCaptureMainPattern();
      if (protocol.isMeshScan() && !protocol.isAnteriorScan() && pattern) {
        if (sv::isAdjustablePosteriorMesh(protocol)) kind = "adjustable";
        else if (!pattern->getResizable() && !pattern->getRotatable()) kind = "fixed";
      }
    }
    std::printf("protocol[%d]=%s\n", n++, kind);
  }
  return n ? 0 : 3;
}
