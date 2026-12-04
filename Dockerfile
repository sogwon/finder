FROM node:22-alpine

WORKDIR /app
COPY package.json server.js ./
COPY lib ./lib
COPY public ./public

# 업로드된 사이트와 세션 서명 키가 저장되는 곳. 볼륨으로 연결해 컨테이너를 새로 만들어도 유지한다.
RUN mkdir -p /data && chown node:node /data
VOLUME /data

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000 \
    DATA_DIR=/data

USER node
EXPOSE 3000
CMD ["node", "server.js"]
