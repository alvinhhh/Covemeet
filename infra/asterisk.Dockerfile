# Native SIP validation PBX; not a production carrier deployment.
FROM debian:trixie-slim@sha256:a99cfc517144bc59b1978475ec53b46ecabec7e43635402ee5b77cc54cd1b20a AS build
ARG ASTERISK_VERSION=22.11.0
ARG LIBXML2_VERSION=2.15.4
ARG LIBXML2_SHA256=98087fd181d9070724f3fbc65c7377db03038eb92bd882374daff44940138821
ARG ASTERISK_SHA256=3bd5ee040509a3d3cd9b1ba9520c18e6ec0a7e7981ca68c457dcd36ba3c54d94
RUN apt-get update && apt-get install -y --no-install-recommends build-essential ca-certificates curl patch pkg-config python3 \
    libssl-dev libsrtp2-dev zlib1g-dev xz-utils libsqlite3-dev libjansson-dev uuid-dev libedit-dev libncurses-dev \
    espeak-ng sox \
    && dpkg --compare-versions "$(dpkg-query -W -f='${Version}' libssl-dev)" ge '3.5.10-1~deb13u1' \
    && dpkg --compare-versions "$(dpkg-query -W -f='${Version}' zlib1g-dev)" ge '1:1.3.dfsg+really1.3.1-1+deb13u1' \
    && rm -rf /var/lib/apt/lists/*
ENV PKG_CONFIG_PATH=/usr/local/lib/pkgconfig
WORKDIR /build/libxml2
RUN curl --fail --location --retry 1 --max-time 180 "https://download.gnome.org/sources/libxml2/2.15/libxml2-${LIBXML2_VERSION}.tar.xz" -o libxml2.tar.xz \
    && echo "${LIBXML2_SHA256}  libxml2.tar.xz" | sha256sum --check --strict \
    && tar -xJf libxml2.tar.xz --strip-components=1 && rm libxml2.tar.xz \
    && CFLAGS='-O2 -fno-semantic-interposition' ./configure --prefix=/usr/local --libdir=/usr/local/lib --disable-static --with-legacy --without-python --without-docs \
    && make -j2 && make install && ldconfig \
    && test "$(pkg-config --modversion libxml-2.0)" = "${LIBXML2_VERSION}" \
    && install -D -m 0644 Copyright /usr/local/share/licenses/libxml2/Copyright
WORKDIR /build
RUN curl --fail --location --retry 3 --max-time 180 "https://downloads.asterisk.org/pub/telephony/asterisk/old-releases/asterisk-${ASTERISK_VERSION}.tar.gz" -o asterisk.tar.gz \
    && echo "${ASTERISK_SHA256}  asterisk.tar.gz" | sha256sum --check --strict \
    && tar -xzf asterisk.tar.gz --strip-components=1 && rm asterisk.tar.gz
COPY infra/asterisk/inbound-tls.patch /build/inbound-tls.patch
RUN patch --batch --fuzz=0 -p1 < /build/inbound-tls.patch
RUN ./configure --with-pjproject-bundled --with-jansson --with-ssl --with-srtp --without-dahdi --without-pri \
    && make menuselect.makeopts \
    && menuselect/menuselect --disable BUILD_NATIVE --disable-category MENUSELECT_CORE_SOUNDS --disable-category MENUSELECT_MOH --disable-category MENUSELECT_EXTRA_SOUNDS menuselect.makeopts \
    && make -j4 NOISY_BUILD=yes && make install DESTDIR=/staging
COPY infra/asterisk/prompts.sh /build/prompts.sh
RUN sh /build/prompts.sh /staging/var/lib/asterisk/sounds/en

FROM debian:trixie-slim@sha256:a99cfc517144bc59b1978475ec53b46ecabec7e43635402ee5b77cc54cd1b20a
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates libssl3t64 openssl-provider-legacy libsrtp2-1 zlib1g \
    libsqlite3-0 libjansson4 libuuid1 libedit2 libncurses6 libstdc++6 libpcre2-8-0 \
    apt libapt-pkg7.0 libc6 libc-bin login.defs passwd \
    && for package in login.defs passwd; do \
         dpkg --compare-versions "$(dpkg-query -W -f='${Version}' "$package")" ge '1:4.17.5-0+deb13u1' || exit 1; \
       done \
    && dpkg --compare-versions "$(dpkg-query -W -f='${Version}' apt)" ge '3.0.4' \
    && for package in libc6 libc-bin; do \
         dpkg --compare-versions "$(dpkg-query -W -f='${Version}' "$package")" ge '2.41-12+deb13u6' || exit 1; \
       done \
    && for package in libssl3t64 openssl-provider-legacy; do \
         dpkg --compare-versions "$(dpkg-query -W -f='${Version}' "$package")" ge '3.5.10-1~deb13u1' || exit 1; \
       done \
    && dpkg --compare-versions "$(dpkg-query -W -f='${Version}' libpcre2-8-0)" ge '10.46-1~deb13u3' \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd -g 10001 asterisk && useradd -u 10001 -g asterisk -M -s /usr/sbin/nologin asterisk
COPY --from=build /usr/local/lib/libxml2.so.16* /usr/local/lib/
COPY --from=build /usr/local/share/licenses/libxml2/Copyright /usr/local/share/licenses/libxml2/Copyright
RUN ldconfig
COPY --from=build /staging/usr/ /usr/
COPY --from=build /staging/var/lib/asterisk/ /var/lib/asterisk/
RUN ldd /usr/sbin/asterisk > /tmp/asterisk-libraries \
    && grep -F 'libxml2.so.16 => /usr/local/lib/libxml2.so.16' /tmp/asterisk-libraries \
    && ! grep -F 'not found' /tmp/asterisk-libraries \
    && rm /tmp/asterisk-libraries
RUN mkdir -p /var/run/asterisk /var/log/asterisk /var/spool/asterisk /var/lib/asterisk /etc/asterisk \
    && chown -R 10001:10001 /var/run/asterisk /var/log/asterisk /var/spool/asterisk /var/lib/asterisk
USER 10001:10001
ENTRYPOINT ["/usr/sbin/asterisk", "-f", "-n", "-C", "/etc/asterisk/asterisk.conf"]
