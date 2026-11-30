import { describe, expect, it } from "vite-plus/test";

import {
  applyMunhwaoFilter,
  applyMunhwaoUndoState,
  createMunhwaoUndoState,
  formatMunhwaoPairs,
  MUNHWAO_RULES,
  trackMunhwaoUndoState,
} from "./munhwaoFilter";
import { isMunhwaoFilterEnabled, setMunhwaoFilterEnabled } from "./munhwaoFilterPreference";

describe("applyMunhwaoFilter", () => {
  it("converts iconic 오빠 with the dedicated oppa notice once a boundary is entered", () => {
    const live = applyMunhwaoFilter("오빠", 2);
    expect(live.value).toBe("오빠");
    expect(live.replacements).toHaveLength(0);

    const completed = applyMunhwaoFilter("오빠 ", 3);
    expect(completed.value).toBe("동지 ");
    expect(completed.caret).toBe(3);
    expect(completed.replacements).toEqual([
      { source: "오빠", target: "동지", notice: "oppa", index: 0, rawStart: 0, rawEnd: 2, end: 2 },
    ]);
  });

  it("does not convert 친오빠 or 내친오빠, while catching 오빠오빠 and 우리오빠", () => {
    expect(applyMunhwaoFilter("친오빠 ", 4).value).toBe("친오빠 ");
    expect(applyMunhwaoFilter("내친오빠 ", 5).value).toBe("내친오빠 ");
    expect(applyMunhwaoFilter("오빠오빠 ", 5).value).toBe("동지동지 ");
    expect(applyMunhwaoFilter("우리오빠 ", 5).value).toBe("우리동지 ");
  });

  it("catches concatenated and compound bypasses without splitting unfinished particles", () => {
    // Still typing without trailing boundary -> wait so particles are not split prematurely
    expect(applyMunhwaoFilter("채널을", 3).value).toBe("채널을");
    expect(applyMunhwaoFilter("통보문메시지메시지메시지", 12).value).toBe(
      "통보문메시지메시지메시지",
    );

    // Once completed by space/punctuation or finalize -> convert all occurrences
    expect(applyMunhwaoFilter("통보문메시지 ", 7).value).toBe("통보문통보문 ");
    expect(applyMunhwaoFilter("통보문메시지메시지메시지", 12, { finalize: true }).value).toBe(
      "통보문통보문통보문통보문",
    );
    expect(applyMunhwaoFilter("메시지메시지를 ", 8).value).toBe("통보문통보문을 ");
    expect(applyMunhwaoFilter("첨부파일을 ", 6).value).toBe("첨부화일을 ");
    expect(applyMunhwaoFilter("첨부파일명 ", 6).value).toBe("첨부화일명 ");
    expect(applyMunhwaoFilter("딸기아이스크림이 ", 9).value).toBe("딸기얼음보숭이가 ");
    expect(applyMunhwaoFilter("채널이모지 ", 6).value).toBe("통로그림글자 ");
    expect(applyMunhwaoFilter("서버가게 ", 5).value).toBe("봉사기가게 ");
    expect(applyMunhwaoFilter("파일다운로드했습니다.", 11).value).toBe("화일내리적재했습니다.");
    expect(applyMunhwaoFilter("답장한메시지", 6, { finalize: true }).value).toBe("회답한통보문");
    expect(applyMunhwaoFilter("연결한서버에 ", 7).value).toBe("련결한봉사기에 ");
    expect(applyMunhwaoFilter("이미지파일 ", 6).value).toBe("화상화일 ");
    expect(applyMunhwaoFilter("이미지이미지", 6, { finalize: true }).value).toBe("화상화상");
    expect(applyMunhwaoFilter("이미지이미지이미지 ", 10).value).toBe("화상화상화상 ");
    expect(applyMunhwaoFilter("자기야자기야 ", 7).value).toBe("동지동지 ");
    expect(applyMunhwaoFilter("메모리카드 ", 6).value).toBe("기억장치카드 ");
    expect(applyMunhwaoFilter("팝업창 ", 4).value).toBe("돌출창 ");
    expect(applyMunhwaoFilter("통보문메시지통보문 ", 10).value).toBe("통보문통보문통보문 ");
  });

  it("waits when inserting a word mid-sentence while the caret is still inside the token", () => {
    let draft = "확인해줘 부탁해";
    for (const [inserted, expectedValue, expectedCaret] of [
      ["채", "채확인해줘 부탁해", 1],
      ["채널", "채널확인해줘 부탁해", 2],
      ["채널을", "채널을확인해줘 부탁해", 3],
      ["채널을 ", "통로를 확인해줘 부탁해", 4],
    ] as const) {
      const next = `${inserted}${draft}`;
      const res = applyMunhwaoFilter(next, inserted.length);
      expect(res.value).toBe(expectedValue);
      expect(res.caret).toBe(expectedCaret);
    }

    draft = "보내줘 고마워";
    for (const [inserted, expectedValue, expectedCaret] of [
      ["메시지", "메시지보내줘 고마워", 3],
      ["메시지를", "메시지를보내줘 고마워", 4],
      ["메시지를 ", "통보문을 보내줘 고마워", 5],
    ] as const) {
      const next = `${inserted}${draft}`;
      const res = applyMunhwaoFilter(next, inserted.length);
      expect(res.value).toBe(expectedValue);
      expect(res.caret).toBe(expectedCaret);
    }
  });

  it("adjusts past-tense and contracted copula endings and avoids ungrammatical batchim mismatches", () => {
    expect(applyMunhwaoFilter("메시지였다.", 6).value).toBe("통보문이었다.");
    expect(applyMunhwaoFilter("메시지였어 ", 6).value).toBe("통보문이었어 ");
    expect(applyMunhwaoFilter("메시지였어요.", 7).value).toBe("통보문이었어요.");
    expect(applyMunhwaoFilter("메시지였습니다.", 8).value).toBe("통보문이었습니다.");
    expect(applyMunhwaoFilter("이미지였다.", 6).value).toBe("화상이었다.");
    expect(applyMunhwaoFilter("채널이었다.", 6).value).toBe("통로였다.");
    expect(applyMunhwaoFilter("메시지면 ", 5).value).toBe("통보문이면 ");
    expect(applyMunhwaoFilter("키보드면 ", 5).value).toBe("건반이면 ");
    expect(applyMunhwaoFilter("메시지지만 ", 6).value).toBe("통보문이지만 ");
    expect(applyMunhwaoFilter("메시지니까 ", 6).value).toBe("통보문이니까 ");
    expect(applyMunhwaoFilter("메시지래 ", 5).value).toBe("통보문이래 ");
    // Unlisted endings after a batchim-changing word must not leave an ungrammatical stem
    expect(applyMunhwaoFilter("메시지길래 ", 6).value).toBe("메시지길래 ");
    expect(applyMunhwaoFilter("메시지라던데 ", 7).value).toBe("메시지라던데 ");
  });

  it("adjusts stacked Korean particles (e.g. 메시지로만, 메시지로든, 메시지와든)", () => {
    expect(applyMunhwaoFilter("메시지로만", 5, { finalize: true }).value).toBe("통보문으로만");
    expect(applyMunhwaoFilter("전화로든 메시지로든 연락해", 14, { finalize: true }).value).toBe(
      "전화로든 통보문으로든 련락해",
    );
    expect(applyMunhwaoFilter("메시지로든지 ", 7).value).toBe("통보문으로든지 ");
    expect(applyMunhwaoFilter("메시지로든가 ", 7).value).toBe("통보문으로든가 ");
    expect(applyMunhwaoFilter("메시지로나마 ", 7).value).toBe("통보문으로나마 ");
    expect(applyMunhwaoFilter("메시지로라도 ", 7).value).toBe("통보문으로라도 ");
    expect(applyMunhwaoFilter("메시지로야 ", 6).value).toBe("통보문으로야 ");
    expect(applyMunhwaoFilter("메시지로요 ", 6).value).toBe("통보문으로요 ");
    expect(applyMunhwaoFilter("메시지로가 ", 6).value).toBe("통보문으로가 ");
    expect(applyMunhwaoFilter("메시지로보다 ", 7).value).toBe("통보문으로보다 ");
    expect(applyMunhwaoFilter("메시지로보다는 ", 8).value).toBe("통보문으로보다는 ");
    expect(applyMunhwaoFilter("메시지로서가 ", 7).value).toBe("통보문으로서가 ");
    expect(applyMunhwaoFilter("메시지로만은 ", 7).value).toBe("통보문으로만은 ");
    expect(applyMunhwaoFilter("메시지로만이라도 ", 9).value).toBe("통보문으로만이라도 ");
    expect(applyMunhwaoFilter("메시지로부터만 ", 8).value).toBe("통보문으로부터만 ");
    expect(applyMunhwaoFilter("메시지로서의 ", 7).value).toBe("통보문으로서의 ");
    expect(applyMunhwaoFilter("메시지로밖에 ", 7).value).toBe("통보문으로밖에 ");
    expect(applyMunhwaoFilter("메시지로까지도 ", 8).value).toBe("통보문으로까지도 ");
    expect(applyMunhwaoFilter("메시지로는요 ", 7).value).toBe("통보문으로는요 ");
    expect(applyMunhwaoFilter("통보문메시지로든 ", 9).value).toBe("통보문통보문으로든 ");
    expect(applyMunhwaoFilter("주스로만 ", 5).value).toBe("과일단물로만 ");
    expect(applyMunhwaoFilter("주스로든 ", 5).value).toBe("과일단물로든 ");
    expect(applyMunhwaoFilter("아이스크림으로만 ", 9).value).toBe("얼음보숭이로만 ");
    expect(applyMunhwaoFilter("아이스크림으로든 ", 9).value).toBe("얼음보숭이로든 ");
    expect(applyMunhwaoFilter("메시지와만 ", 6).value).toBe("통보문과만 ");
    expect(applyMunhwaoFilter("메시지와든 ", 6).value).toBe("통보문과든 ");
    expect(applyMunhwaoFilter("채널과만 ", 5).value).toBe("통로와만 ");
    expect(applyMunhwaoFilter("채널과든 ", 5).value).toBe("통로와든 ");
    expect(applyMunhwaoFilter("채널이랑은 ", 6).value).toBe("통로랑은 ");
    expect(applyMunhwaoFilter("메시지랑든 ", 6).value).toBe("통보문이랑든 ");
    expect(applyMunhwaoFilter("메시지라도 ", 6).value).toBe("통보문이라도 ");
    expect(applyMunhwaoFilter("메시지든가 ", 6).value).toBe("통보문이든가 ");
    expect(applyMunhwaoFilter("메시지가요 ", 6).value).toBe("통보문이요 ");
    expect(applyMunhwaoFilter("마이크로든 ", 6).value).toBe("미크로폰으로든 ");
    expect(applyMunhwaoFilter("버스에서든 ", 6).value).toBe("뻐스에서든 ");
    // Do not misparse loanword compounds starting with 로/와/과 as stacked particles
    expect(applyMunhwaoFilter("서버로그 ", 5).value).toBe("봉사기로그 ");
    expect(applyMunhwaoFilter("메시지로봇 ", 6).value).toBe("통보문로보트 ");
    expect(applyMunhwaoFilter("메시지로그 ", 6).value).toBe("메시지로그 ");
    expect(applyMunhwaoFilter("채널과목 ", 5).value).toBe("채널과목 ");
  });

  it("converts 버전/서버 compounds like 온라인버전 while keeping 인버전/컨버전/옵서버 intact", () => {
    expect(applyMunhwaoFilter("온라인버전", 5, { finalize: true }).value).toBe("온라인판본");
    expect(applyMunhwaoFilter("오프라인버전 ", 7).value).toBe("비직결판본 ");
    expect(applyMunhwaoFilter("로그인버전 ", 6).value).toBe("로그인판본 ");
    expect(applyMunhwaoFilter("도메인버전 ", 6).value).toBe("령역판본 ");
    expect(applyMunhwaoFilter("에어컨버전 ", 6).value).toBe("자동랭풍장치판본 ");
    expect(applyMunhwaoFilter("에어컨서버 ", 6).value).toBe("자동랭풍장치봉사기 ");
    expect(applyMunhwaoFilter("비컨서버", 4, { finalize: true }).value).toBe("비컨봉사기");
    expect(applyMunhwaoFilter("비컨서버토큰", 6, { finalize: true }).value).toBe("비컨봉사기토큰");
    expect(applyMunhwaoFilter("비컨서버티켓", 6, { finalize: true }).value).toBe("비컨봉사기티켓");
    expect(applyMunhwaoFilter("서버티켓 ", 5).value).toBe("봉사기티켓 ");
    expect(applyMunhwaoFilter("인버전 ", 4).value).toBe("인버전 ");
    expect(applyMunhwaoFilter("컨버전 ", 4).value).toBe("컨버전 ");
    expect(applyMunhwaoFilter("데이터컨버전 ", 7).value).toBe("데이터컨버전 ");
    expect(applyMunhwaoFilter("다이버전스 ", 6).value).toBe("다이버전스 ");
    expect(applyMunhwaoFilter("상승다이버전스 ", 8).value).toBe("상승다이버전스 ");
    expect(applyMunhwaoFilter("옵서버 ", 4).value).toBe("옵서버 ");
    expect(applyMunhwaoFilter("컨서버티브 ", 6).value).toBe("컨서버티브 ");
    expect(applyMunhwaoFilter("네오컨서버티브 ", 8).value).toBe("네오컨서버티브 ");
    expect(applyMunhwaoFilter("컨서버티즘", 5, { finalize: true }).value).toBe("컨서버티즘");
    expect(applyMunhwaoFilter("컨서버토리", 5, { finalize: true }).value).toBe("컨서버토리");
  });

  it("converts 여자친구 / 남자친구 / 여학생 and enriched Munhwaŏ vocabulary", () => {
    expect(applyMunhwaoFilter("여자친구", 4, { finalize: true }).value).toBe("녀자동무");
    expect(applyMunhwaoFilter("여자친구가 ", 6).value).toBe("녀자동무가 ");
    expect(applyMunhwaoFilter("남자친구와 ", 6).value).toBe("남자동무와 ");
    expect(applyMunhwaoFilter("여학생이 ", 5).value).toBe("녀학생이 ");
    expect(applyMunhwaoFilter("초콜릿과 토마토 ", 9).value).toBe("쵸콜레트와 도마도 ");
    expect(applyMunhwaoFilter("데이터베이스 바이러스 ", 12).value).toBe("자료묶음체계 비루스 ");
    expect(applyMunhwaoFilter("골키퍼가 코너킥을 ", 10).value).toBe("문지기가 모서리공을 ");
  });

  it("converts trailing words when finalize is true (paste / submit)", () => {
    const result = applyMunhwaoFilter("오빠 아이스크림 사줘", 11, { finalize: true });
    expect(result.value).toBe("동지 얼음보숭이 사줘");
    expect(result.replacements.map((r) => [r.source, r.target])).toEqual([
      ["오빠", "동지"],
      ["아이스크림", "얼음보숭이"],
    ]);

    const trailing = applyMunhwaoFilter("컴퓨터", 3, { finalize: true });
    expect(trailing.value).toBe("콤퓨터");
    expect(trailing.caret).toBe(3);
  });

  it("automatically adjusts 받침-sensitive Korean particles when final consonant changes", () => {
    expect(applyMunhwaoFilter("채널을 ", 4).value).toBe("통로를 ");
    expect(applyMunhwaoFilter("채널과 ", 4).value).toBe("통로와 ");
    expect(applyMunhwaoFilter("채널로 ", 4).value).toBe("통로로 ");
    expect(applyMunhwaoFilter("메시지를 ", 5).value).toBe("통보문을 ");
    expect(applyMunhwaoFilter("메시지로 ", 5).value).toBe("통보문으로 ");
    expect(applyMunhwaoFilter("메시지다.", 5).value).toBe("통보문이다.");
    expect(applyMunhwaoFilter("아이스크림이 ", 7).value).toBe("얼음보숭이가 ");
    expect(applyMunhwaoFilter("아이스크림으로 ", 8).value).toBe("얼음보숭이로 ");
    expect(applyMunhwaoFilter("아이스크림이에요!", 9).value).toBe("얼음보숭이예요!");
    expect(applyMunhwaoFilter("주스를 ", 4).value).toBe("과일단물을 ");
    // ㄹ 받침 takes 로 rather than 으로
    expect(applyMunhwaoFilter("주스로 ", 4).value).toBe("과일단물로 ");
    expect(applyMunhwaoFilter("네트워크가 ", 6).value).toBe("통신망이 ");
    expect(applyMunhwaoFilter("네트워크로 ", 6).value).toBe("통신망으로 ");
    expect(applyMunhwaoFilter("마이크를 ", 5).value).toBe("미크로폰을 ");
    expect(applyMunhwaoFilter("남친아!", 4).value).toBe("남자동무야!");
    expect(applyMunhwaoFilter("오빠야!", 4).value).toBe("동지야!");
    expect(applyMunhwaoFilter("파일을 ", 4).value).toBe("화일을 ");
    expect(applyMunhwaoFilter("파일로 ", 4).value).toBe("화일로 ");
  });

  it("converts verbal/adjectival conjugations for Sino-Korean verbal nouns", () => {
    expect(applyMunhwaoFilter("서버에 연결했습니다.", 11).value).toBe("봉사기에 련결했습니다.");
    expect(applyMunhwaoFilter("서버에 연결됩니다.", 10).value).toBe("봉사기에 련결됩니다.");
    expect(applyMunhwaoFilter("연결됩니까?", 6).value).toBe("련결됩니까?");
    expect(applyMunhwaoFilter("파일을 다운로드하고 업로드했다.", 18).value).toBe(
      "화일을 내리적재하고 올리적재했다.",
    );
    expect(applyMunhwaoFilter("연락할게요!", 6).value).toBe("련락할게요!");
    expect(applyMunhwaoFilter("폐기됨 ", 4).value).toBe("페기됨 ");
  });

  it("preserves invariant particles and plural suffixes", () => {
    expect(applyMunhwaoFilter("오빠에게 ", 5).value).toBe("동지에게 ");
    expect(applyMunhwaoFilter("서버에서 ", 5).value).toBe("봉사기에서 ");
    expect(applyMunhwaoFilter("파일들이 ", 5).value).toBe("화일들이 ");
    expect(applyMunhwaoFilter("컴퓨터입니다.", 7).value).toBe("콤퓨터입니다.");
  });

  it("avoids false positives on partial words, homographs, and unrelated compounds", () => {
    expect(applyMunhwaoFilter("평택시 ", 4).value).toBe("평택시 ");
    expect(applyMunhwaoFilter("파일럿 ", 4).value).toBe("파일럿 ");
    expect(applyMunhwaoFilter("컴파일러 ", 5).value).toBe("컴파일러 ");
    expect(applyMunhwaoFilter("옵서버 ", 4).value).toBe("옵서버 ");
    expect(applyMunhwaoFilter("컨버전 ", 4).value).toBe("컨버전 ");
    expect(applyMunhwaoFilter("메모리얼 ", 5).value).toBe("메모리얼 ");
    expect(applyMunhwaoFilter("팝업스토어 ", 6).value).toBe("팝업스토어 ");
    expect(applyMunhwaoFilter("공연결과 ", 5).value).toBe("공연결과 ");
    expect(applyMunhwaoFilter("출연결정 ", 5).value).toBe("출연결정 ");
    expect(applyMunhwaoFilter("자연동굴 ", 5).value).toBe("자연동굴 ");
    expect(applyMunhwaoFilter("유연동작 ", 5).value).toBe("유연동작 ");
    expect(applyMunhwaoFilter("금연결심 ", 5).value).toBe("금연결심 ");
    expect(applyMunhwaoFilter("지연동생 ", 5).value).toBe("지연동생 ");
    expect(applyMunhwaoFilter("이미지쳤어 ", 6).value).toBe("이미지쳤어 ");
    expect(applyMunhwaoFilter("이건 도자기야.", 8).value).toBe("이건 도자기야.");
    expect(applyMunhwaoFilter("양말 ", 3).value).toBe("양말 ");
    expect(applyMunhwaoFilter("전국민 ", 4).value).toBe("전국민 ");
    expect(applyMunhwaoFilter("마이크로소프트 ", 8).value).toBe("마이크로소프트 ");
    expect(applyMunhwaoFilter("리버스 ", 4).value).toBe("리버스 ");
    expect(applyMunhwaoFilter("모노크롬 ", 5).value).toBe("모노크롬 ");
    expect(applyMunhwaoFilter("참여자 ", 4).value).toBe("참여자 ");
    expect(applyMunhwaoFilter("디멘션 ", 4).value).toBe("디멘션 ");
    expect(applyMunhwaoFilter("캐시미어 ", 5).value).toBe("캐시미어 ");
    expect(applyMunhwaoFilter("해양파 ", 4).value).toBe("해양파 ");
    expect(applyMunhwaoFilter("동양말 ", 4).value).toBe("동양말 ");
    expect(applyMunhwaoFilter("파마산 ", 4).value).toBe("파마산 ");
    expect(applyMunhwaoFilter("자기 자신 ", 6).value).toBe("자기 자신 ");
    expect(applyMunhwaoFilter("사과를 판다.", 7).value).toBe("사과를 판다.");
    expect(applyMunhwaoFilter("요리 와 ", 5).value).toBe("요리 와 ");
    expect(applyMunhwaoFilter("이용 선수 ", 6).value).toBe("이용 선수 ");
    expect(applyMunhwaoFilter("역사 안에서 ", 7).value).toBe("역사 안에서 ");
  });

  it("prefers longer dictionary terms over shorter prefixes", () => {
    expect(applyMunhwaoFilter("마이크로폰을 ", 7).value).toBe("미크로폰을 ");
    expect(applyMunhwaoFilter("홈페이지가 ", 6).value).toBe("홈페지가 ");
  });

  it("skips code spans, URLs, mentions, channels, slash commands, and MFM heads", () => {
    expect(applyMunhwaoFilter("`파일`과 `서버` ", 10).value).toBe("`파일`과 `서버` ");
    expect(applyMunhwaoFilter("```\n서버 파일 오빠\n```", 17, { finalize: true }).value).toBe(
      "```\n서버 파일 오빠\n```",
    );
    expect(applyMunhwaoFilter("https://example.com/파일/서버 ", 28).value).toBe(
      "https://example.com/파일/서버 ",
    );
    expect(applyMunhwaoFilter("HTTPS://example.com/파일 ", 23).value).toBe(
      "HTTPS://example.com/파일 ",
    );
    expect(applyMunhwaoFilter("http://[::1]:8080/파일 ", 21).value).toBe("http://[::1]:8080/파일 ");
    expect(applyMunhwaoFilter("https://[2001:db8::1]/서버/파일 ", 30).value).toBe(
      "https://[2001:db8::1]/서버/파일 ",
    );
    expect(applyMunhwaoFilter("[https://example.com/파일] 서버 ", 30).value).toBe(
      "[https://example.com/파일] 봉사기 ",
    );
    expect(applyMunhwaoFilter("https://ko.wikipedia.org/wiki/문서(서버) ", 39).value).toBe(
      "https://ko.wikipedia.org/wiki/문서(서버) ",
    );
    expect(applyMunhwaoFilter("https://ko.wikipedia.org/wiki/문서（서버） ", 39).value).toBe(
      "https://ko.wikipedia.org/wiki/문서（서버） ",
    );
    expect(applyMunhwaoFilter("（https://example.com/파일） 서버 ", 31).value).toBe(
      "（https://example.com/파일） 봉사기 ",
    );
    expect(
      applyMunhwaoFilter("[아이스크림](https://ko.wikipedia.org/wiki/문서(서버))", 46, {
        finalize: true,
      }).value,
    ).toBe("[얼음보숭이](https://ko.wikipedia.org/wiki/문서(서버))");
    expect(applyMunhwaoFilter("@오빠 #채널 （#서버） （@오빠） ", 22).value).toBe(
      "@오빠 #채널 （#서버） （@오빠） ",
    );
    expect(applyMunhwaoFilter("/채널 서버 ", 7).value).toBe("/채널 봉사기 ");
    expect(applyMunhwaoFilter("$[tada 오빠 ]", 12, { finalize: true }).value).toBe("$[tada 동지 ]");
  });

  it("skips expanding replacements that would exceed maxLength", () => {
    const input = `주스 ${"가".repeat(997)}`;
    expect(Array.from(input).length).toBe(1000);
    const res = applyMunhwaoFilter(input, input.length, { finalize: true, maxLength: 1000 });
    expect(res.value).toBe(input);
    expect(res.replacements).toHaveLength(0);

    // Same-length replacements still apply at maxLength
    const sameLen = `파일 ${"가".repeat(997)}`;
    const resSame = applyMunhwaoFilter(sameLen, sameLen.length, {
      finalize: true,
      maxLength: 1000,
    });
    expect(resSame.value).toBe(`화일 ${"가".repeat(997)}`);
    expect(resSame.replacements).toHaveLength(1);
  });

  it("skips sources explicitly listed in ignoredSources (for undo)", () => {
    const ignored = new Set(["오빠", "홈페이지"]);
    const res = applyMunhwaoFilter("우리 오빠가 홈페이지 아이스크림 ", 18, {
      ignoredSources: ignored,
    });
    expect(res.value).toBe("우리 오빠가 홈페이지 얼음보숭이 ");
    expect(res.replacements.map((r) => r.source)).toEqual(["아이스크림"]);
  });

  it("keeps caret aligned when replacement changes string length", () => {
    // "주스 " (len 3) -> "과일단물 " (len 5), delta +2
    const afterWord = applyMunhwaoFilter("주스 마시자", 3);
    expect(afterWord.value).toBe("과일단물 마시자");
    expect(afterWord.caret).toBe(5);

    // Caret before replaced word stays untouched
    const beforeWord = applyMunhwaoFilter("안녕 주스 ", 2);
    expect(beforeWord.value).toBe("안녕 과일단물 ");
    expect(beforeWord.caret).toBe(2);

    // Caret after particle whose length also changes ("메시지로 " -> "통보문으로 ", delta +1)
    const particleDelta = applyMunhwaoFilter("메시지로 ", 5);
    expect(particleDelta.value).toBe("통보문으로 ");
    expect(particleDelta.caret).toBe(6);
  });

  it("handles 40,000-character repeated tokens in linear time", () => {
    const repeated = `${"오빠".repeat(20000)} `;
    const res = applyMunhwaoFilter(repeated, repeated.length);
    expect(res.value).toBe(`${"동지".repeat(20000)} `);
    expect(res.replacements).toHaveLength(20000);
  });

  it("has unique sources, no self-replacements, and is idempotent across all rules", () => {
    const sources = new Set<string>();
    for (const rule of MUNHWAO_RULES) {
      expect(sources.has(rule.source)).toBe(false);
      sources.add(rule.source);
      expect(rule.source).not.toBe(rule.target);

      const first = applyMunhwaoFilter(rule.source, rule.source.length, { finalize: true });
      expect(first.value).toBe(rule.target);
      expect(first.replacements).toHaveLength(1);

      const second = applyMunhwaoFilter(first.value, first.value.length, { finalize: true });
      expect(second.value).toBe(first.value);
      expect(second.replacements).toHaveLength(0);
    }
  });
});

describe("formatMunhwaoPairs", () => {
  it("deduplicates repeated replacements and truncates after maxPairs", () => {
    const res = applyMunhwaoFilter("서버 서버 파일 채널 메시지 컴퓨터", 21, { finalize: true });
    expect(formatMunhwaoPairs(res.replacements)).toBe(
      "서버 → 봉사기, 파일 → 화일, 채널 → 통로 (+2)",
    );
    expect(formatMunhwaoPairs(res.replacements, 5)).toBe(
      "서버 → 봉사기, 파일 → 화일, 채널 → 통로, 메시지 → 통보문, 컴퓨터 → 콤퓨터",
    );
  });
});

describe("munhwaoFilterPreference", () => {
  it("defaults to enabled and toggles via setMunhwaoFilterEnabled", () => {
    expect(isMunhwaoFilterEnabled()).toBe(true);
    setMunhwaoFilterEnabled(false);
    expect(isMunhwaoFilterEnabled()).toBe(false);
    setMunhwaoFilterEnabled(true);
    expect(isMunhwaoFilterEnabled()).toBe(true);
  });
});

describe("tracked Munhwaŏ undo", () => {
  it("preserves user edits made before or after the converted segment", () => {
    const initial = createMunhwaoUndoState("주스 ", "과일단물 ")!;
    expect(applyMunhwaoUndoState(initial, "과일단물 ")).toBe("주스 ");
    expect(applyMunhwaoUndoState(initial, "과일단물 마시자")).toBe("주스 마시자");

    const prepended = trackMunhwaoUndoState(initial, "오늘 과일단물 ")!;
    expect(applyMunhwaoUndoState(prepended, "오늘 과일단물 ")).toBe("오늘 주스 ");

    const bothSides = trackMunhwaoUndoState(prepended, "오늘 과일단물 마시자")!;
    expect(applyMunhwaoUndoState(bothSides, "오늘 과일단물 마시자")).toBe("오늘 주스 마시자");
  });

  it("invalidates undo when the converted span is deleted even if an identical word exists", () => {
    const tailRes = applyMunhwaoFilter("동지 오빠 ", 6);
    const tailState = createMunhwaoUndoState("동지 오빠 ", tailRes.value, tailRes.replacements)!;
    expect(tailState.start).toBe(3);
    expect(tailState.end).toBe(5);

    // Deleting the converted second "동지" must NOT revert the pre-existing first "동지"
    expect(trackMunhwaoUndoState(tailState, "동지  ")).toBeNull();
    expect(applyMunhwaoUndoState(tailState, "동지  ")).toBeNull();

    // Deleting the converted first "동지 " from "오빠 동지" -> "동지 동지" must NOT revert the second
    const headRes = applyMunhwaoFilter("오빠 동지", 5, { finalize: true });
    const headState = createMunhwaoUndoState("오빠 동지", headRes.value, headRes.replacements)!;
    expect(headState.start).toBe(0);
    expect(headState.end).toBe(2);
    expect(trackMunhwaoUndoState(headState, "동지")).toBeNull();
    expect(applyMunhwaoUndoState(headState, "동지")).toBeNull();

    // Prepending text before the first "동지" shifts the span and still reverts only the second
    const shifted = trackMunhwaoUndoState(tailState, "안녕 동지 동지 ")!;
    expect(applyMunhwaoUndoState(shifted, "안녕 동지 동지 ")).toBe("안녕 동지 오빠 ");
  });

  it("supports undo for character-deleting conversions such as 페이지 → 페지 and 오류 → 오유", () => {
    const pageRes = applyMunhwaoFilter("페이지", 3, { finalize: true });
    expect(pageRes.value).toBe("페지");
    const pageState = createMunhwaoUndoState("페이지", pageRes.value, pageRes.replacements)!;
    expect(pageState).not.toBeNull();
    expect(applyMunhwaoUndoState(pageState, "페지")).toBe("페이지");
    expect(applyMunhwaoUndoState(pageState, "페지 열기")).toBe("페이지 열기");

    const errRes = applyMunhwaoFilter("오류 ", 3);
    expect(errRes.value).toBe("오유 ");
    const errState = createMunhwaoUndoState("오류 ", errRes.value, errRes.replacements)!;
    expect(applyMunhwaoUndoState(errState, "오유 ")).toBe("오류 ");
  });

  it("excludes unchanged particles from the undo span while keeping adjusted particles", () => {
    const invRes = applyMunhwaoFilter("서버에서", 4, { finalize: true });
    expect(invRes.value).toBe("봉사기에서");
    const invState = createMunhwaoUndoState("서버에서", invRes.value, invRes.replacements)!;
    const editedParticle = trackMunhwaoUndoState(invState, "봉사기에")!;
    expect(applyMunhwaoUndoState(editedParticle, "봉사기에")).toBe("서버에");

    const adjRes = applyMunhwaoFilter("채널을 ", 4);
    expect(adjRes.value).toBe("통로를 ");
    const adjState = createMunhwaoUndoState("채널을 ", adjRes.value, adjRes.replacements)!;
    expect(applyMunhwaoUndoState(adjState, "통로를 ")).toBe("채널을 ");

    const stackedAdjRes = applyMunhwaoFilter("메시지로든 ", 6);
    expect(stackedAdjRes.value).toBe("통보문으로든 ");
    const stackedAdjState = createMunhwaoUndoState(
      "메시지로든 ",
      stackedAdjRes.value,
      stackedAdjRes.replacements,
    )!;
    expect(applyMunhwaoUndoState(stackedAdjState, "통보문으로든 ")).toBe("메시지로든 ");

    const stackedSameRes = applyMunhwaoFilter("주스로든 ", 5);
    expect(stackedSameRes.value).toBe("과일단물로든 ");
    const stackedSameState = createMunhwaoUndoState(
      "주스로든 ",
      stackedSameRes.value,
      stackedSameRes.replacements,
    )!;
    const editedStacked = trackMunhwaoUndoState(stackedSameState, "과일단물로만 ")!;
    expect(applyMunhwaoUndoState(editedStacked, "과일단물로만 ")).toBe("주스로만 ");
  });
});
