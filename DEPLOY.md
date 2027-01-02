# finder 운영 배포

사이트 주소가 `도메인/이름/` 형태라서 **호스트 이름 하나와 일반 HTTPS 인증서**만 있으면 됩니다.
와일드카드 도메인·와일드카드 인증서·DNS API 토큰은 필요 없습니다.

필요한 것은 세 가지입니다.

| 항목 | 설명 |
| --- | --- |
| 항상 켜져 있는 서버 | Node.js 프로세스가 계속 떠 있어야 합니다(서버리스 불가) |
| 지워지지 않는 디스크 | 업로드된 사이트와 세션 서명 키가 `DATA_DIR`에 저장됩니다 |
| HTTPS 주소 하나 | Google 로그인은 `localhost`가 아니면 HTTPS 주소만 허용합니다 |

아래 두 방법 중 하나를 고르세요.

## 방법 A: 주소와 HTTPS를 제공하는 컨테이너 플랫폼

Fly.io, Render, Railway처럼 앱마다 `https://앱이름.플랫폼도메인` 주소와 인증서를 자동으로 주는 플랫폼에
이 저장소의 `Dockerfile`을 그대로 올리면, 도메인을 사지 않아도 됩니다. 플랫폼에서 다음을 설정하세요.

- **영구 볼륨**을 `/data`에 연결합니다. 볼륨이 없으면 재배포할 때마다 사이트가 사라집니다.
- **환경 변수**

  | 변수 | 값 |
  | --- | --- |
  | `BASE_URL` | 플랫폼이 준 주소. 예: `https://my-finder.fly.dev` |
  | `TRUST_PROXY` | `1` |
  | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | Google OAuth 클라이언트 |
  | `AXYL_APP_ID`, `AXYL_CLIENT_ID` | (선택) Google 로그인을 Hive Axyl을 거쳐 처리할 때의 App ID와 보안 키의 Client ID |
  | `GOOGLE_ALLOWED_DOMAINS` | 로그인(=배포)을 허용할 조직 도메인. 예: `example.com` |
  | `SITE_ACCESS` | `domain`(전체 공개를 막고 기본은 도메인 제한) 또는 `public`(사이트마다 전체 공개·도메인 제한·비공개 선택) |

- 컨테이너는 **3000번 포트**로 받습니다.
- 인스턴스는 **1개**로 고정합니다(디스크를 공유하지 않으므로 여러 개로 늘리면 안 됩니다).
- 플랫폼의 요청 본문 크기 제한이 `MAX_SITE_MB`(기본 30MB)보다 작지 않은지 확인합니다.

그다음 [Google 콘솔](#google-콘솔)을 설정합니다.

## 방법 B: 리눅스 서버 + Docker Compose

```
인터넷 ──HTTPS──> Caddy (인증서 자동 발급·갱신) ──> finder (Node.js) ──> 디스크 볼륨
```

준비물은 공인 IP가 있는 리눅스 서버(Ubuntu 22.04 이상, 메모리 1GB)와 도메인 하나입니다.

1. 도메인의 DNS에 A 레코드 하나를 만들어 서버 IP를 가리키게 합니다(예: `finder.example.com`).
2. 서버 방화벽에서 80, 443 포트(TCP)와 443(UDP)을 엽니다.
3. 서버에서:

   ```bash
   # Docker 설치
   curl -fsSL https://get.docker.com | sudo sh

   # 프로젝트 복사 (data 폴더와 .env는 올리지 않습니다)
   #   내 PC에서: scp -r finder 사용자@서버:~/finder   또는 git clone
   cd ~/finder

   # 설정
   cp deploy/env.example .env
   nano .env            # FINDER_DOMAIN, GOOGLE_* 입력
   chmod 600 .env

   # 실행
   sudo docker compose up -d --build
   sudo docker compose logs -f     # 인증서 발급과 "finder 실행 중" 확인
   ```

처음 실행하면 인증서 발급에 잠깐 시간이 걸립니다. `https://도메인`이 열리고 로그인되면 끝입니다.

## Google 콘솔

- OAuth 클라이언트의 **승인된 리디렉션 URI**에 `https://도메인/auth/google/callback`을 추가합니다.
- 회사 계정만 쓸 거라면 OAuth 동의 화면의 사용자 유형을 **내부**로 둡니다.

## 어떤 주소를 쓸지

업로드된 사이트는 서비스와 같은 호스트에서 열립니다. 업로드된 HTML은 그 호스트(와 상위 도메인)에 쿠키를 심을 수 있으므로,
**다른 서비스와 쿠키를 공유하는 도메인에는 올리지 마세요.**

- 플랫폼이 주는 주소(`*.fly.dev`, `*.onrender.com` 등)는 앱마다 쿠키가 분리되어 있어 괜찮습니다.
- 회사 주 도메인의 하위 주소(`finder.example.com`)에 올리면 `example.com`의 다른 서비스에 영향을 줄 수 있습니다. 전용 도메인을 쓰는 편이 안전합니다.

같은 주소를 쓰는 데 따른 그 밖의 한계와 권장 설정은 `README.md`의 "보안" 절을 참고하세요.

## Node.js 앱 실행 켜기 (선택)

`APPS=1`이면 올린 Node.js 프로젝트(또는 Dockerfile)를 컨테이너로 빌드해 실행합니다(README의 "Running Node.js apps" 참고).
finder가 Docker를 직접 다루므로 **방법 B(내 리눅스 서버)에서만** 쓸 수 있습니다. 방법 A의 플랫폼은 Docker 소켓을 주지 않습니다.

1. `docker-compose.yml`에서 `# --- 앱 실행` 표시가 있는 줄들의 주석을 풉니다. 하는 일은 다음과 같습니다.
   - finder 컨테이너에 호스트의 Docker 소켓(`/var/run/docker.sock`)을 연결합니다.
   - finder와 앱 컨테이너가 함께 쓰는 `finder-apps` 네트워크를 만들고 `APP_NETWORK=finder-apps`로 알려 줍니다.
   - 소켓에 접근할 수 있도록 finder 프로세스를 호스트의 `docker` 그룹에 넣습니다.
2. `.env`에 Docker 그룹 번호를 넣습니다: `echo "DOCKER_GID=$(getent group docker | cut -d: -f3)" >> .env`
3. 기본 이미지를 미리 받아 둡니다: `sudo docker pull node:22-alpine`
4. `sudo docker compose up -d --build`

알아 둘 점:

- Docker 소켓에 접근할 수 있으면 호스트의 root와 같습니다. **finder 전용 서버**에서, **믿을 수 있는 사람만 올릴 수 있게**(`GOOGLE_ALLOWED_DOMAINS`) 운영하세요.
- 앱 하나가 기본 메모리 512MB, CPU 0.5개를 씁니다(`APP_MEMORY_MB`, `APP_CPUS`). 15분간 요청이 없으면 멈추므로(`APP_IDLE_MINUTES`) 동시에 떠 있는 앱 수만큼만 자원이 필요합니다. 동시에 떠 있는 앱은 최대 20개이고(`APP_MAX_RUNNING`), 넘으면 가장 오래 쉰 앱부터 멈춥니다.
- **빌드의 프로세스 수 제한(권장).** Dockerfile의 `RUN` 단계는 root로 돌고 프로세스 수 제한이 없어서, fork 폭탄 같은 빌드가 서버를 멈출 수 있습니다. systemd를 쓰는 서버라면 슬라이스를 하나 만들어 빌드를 그 안에 넣으세요.

  ```bash
  # /etc/systemd/system/finder-build.slice
  sudo tee /etc/systemd/system/finder-build.slice >/dev/null <<'UNIT'
  [Slice]
  TasksMax=512
  CPUQuota=200%
  MemoryMax=2G
  UNIT
  sudo systemctl daemon-reload && sudo systemctl start finder-build.slice
  ```

  그리고 `.env`에 `APP_BUILD_CGROUP_PARENT=finder-build.slice`를 넣습니다. Docker가 systemd cgroup 드라이버를 쓸 때(`docker info`의 `Cgroup Driver: systemd`) 동작합니다.
- 앱이 `/tmp` 밖에 쓰는 파일은 크기 제한이 없습니다. 디스크 사용량을 가끔 확인하거나 `APP_READONLY=1`로 앱 파일 시스템을 읽기 전용으로 만드세요(쓰기는 `/tmp` 64MB만 가능).
- 이미지와 컨테이너 이름은 `finder-app`으로 시작합니다. `docker image prune -a`로 앱 이미지가 지워져도, finder가 저장해 둔 원본으로 다음 요청 때 다시 빌드합니다.
- npm 레지스트리에 접속할 수 있어야 빌드됩니다. 사내 레지스트리를 쓴다면 앱 폴더에 `.npmrc`를 넣으세요.

## 자동 배포 (방법 B, 선택)

서버가 5분마다 `main`을 확인해, CI를 통과한 새 커밋이 있으면 그 버전으로 바꿉니다. 서버가 공개 저장소에서 직접 받아 오므로
GitHub에 서버 키를 등록하거나 SSH 포트를 열 필요가 없습니다. `git clone`으로 받은 폴더여야 하고 `git`, `curl`, `python3`, `flock`이 필요합니다.

```bash
cd /root/finder       # 다른 폴더라면 finder-deploy.service의 FINDER_DIR도 고칩니다
sudo install -m 755 deploy/auto-deploy.sh /usr/local/sbin/finder-deploy
sudo install -m 644 deploy/finder-deploy.service deploy/finder-deploy.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now finder-deploy.timer

sudo systemctl start finder-deploy          # 기다리지 않고 지금 확인
sudo journalctl -u finder-deploy -n 50      # 기록
sudo systemctl disable --now finder-deploy.timer   # 끄기
```

- 교체하는 몇 초 동안 접속이 끊깁니다. 빌드에 실패하거나 새 버전이 응답하지 않으면 이전 버전으로 되돌리고, 그 커밋은 다시 시도하지 않습니다. 다시 시도하려면 `/var/lib/finder-deploy/failed`를 지웁니다.
- 배포할 때 **그 시점의 `.env`가 적용**됩니다. `.env`는 되돌리지 않으므로, 고쳤다면 `sudo docker compose up -d`로 바로 적용해 확인해 두세요.
- 서버에서 저장소 파일을 직접 고치면(예: 앱 실행을 켜려고 `docker-compose.yml`을 수정) 자동 배포가 멈춥니다. 그런 설정은 `docker-compose.override.yml`에 넣으세요.
- `main`에 올릴 수 있는 사람은 이 서버에서 코드를 실행할 수 있는 셈입니다. 저장소 쓰기 권한을 제한하세요.
- `deploy/auto-deploy.sh`가 바뀌어도 서버에 설치한 사본은 그대로입니다. 첫 번째 `install` 명령을 다시 실행하세요.
- 저장소를 포크했다면 서비스 파일의 `Environment=`에 `FINDER_REPO=계정/저장소`를 더합니다.

## 운영 (방법 B 기준)

```bash
sudo docker compose logs -f finder          # 로그
sudo docker compose up -d --build           # 코드 변경 후 다시 배포
sudo docker compose down                    # 중지 (데이터는 볼륨에 남음)

# 백업: 업로드된 사이트와 세션 서명 키
sudo docker run --rm -v finder_finder-data:/data -v "$PWD":/backup alpine \
  tar czf /backup/finder-data-$(date +%F).tar.gz -C /data .
```

- **디스크**: 사이트 하나가 최대 30MB(`MAX_SITE_MB`)이고 계정별 총량 제한은 없습니다. 디스크 사용량을 가끔 확인하세요.
- **볼륨 이름**은 프로젝트 폴더 이름을 따릅니다(`finder_finder-data`). 폴더 이름이 다르면 `docker volume ls`로 확인하세요.
- **세션 서명 키**(`session-secret`)는 데이터 볼륨에 있습니다. 볼륨을 지우면 모든 사용자가 로그아웃됩니다.
- **번역 문구**를 고친 뒤에는 다시 빌드해야 반영됩니다.
