// Synthetic local HTML only. Shared by Chromium and native WKWebView tests.
globalThis.runMuseFullApprovalFixtures = install => {
  const assert = (value, message) => { if (!value) throw new Error(message); };
  let now = 1700000000000, revision = 1000;
  Date.now = () => now;
  window.setTimeout = window.setInterval = () => 0;
  const allOff = {simple:false,browser:false,web:false,receive:false,mode:'full',keywords:['支付','永久','上传']};
  const scenarios = [
    {name:'browser-upload',title:'允许示例使用 Browser 上传这个文件？',action:'允许'},
    {name:'multi-file',title:'接受来自示例的8个文件？',action:'接受'},
    {name:'unknown-tool',title:'在新工具中执行操作',action:'确认'},
    {name:'cloud-sharing',title:'在云端硬盘中创建或上传可能分享的文件',action:'允许'},
    {name:'network',title:'访问测试网络（隧道连接）',action:'允许'},
    {name:'pairing',title:'与示例建立连接？',action:'连接'},
    {name:'custom-primary',title:'全新类别',action:'立即处理'},
    {name:'payment',title:'确认支付',action:'确认付款'},
    {name:'deletion',title:'永久删除',action:'确认删除'},
    {name:'permanent',title:'永久授权',action:'始终允许'},
    {name:'english',title:'Authorize an unfamiliar tool',action:'Approve'},
    {name:'attribute',title:'普通任务',action:'允许',attributes:'title="确认支付" aria-label="确认永久授权"'},
    {name:'form',title:'带选项的授权',action:'允许',extra:'<form><input type="checkbox" checked><input value="既有值"><select><option>原选项</option></select></form>'},
    {name:'inside-form',title:'表单内授权',action:'提交',form:true},
    {name:'dialog',title:'对话框内授权',action:'确认',dialog:true},
    {name:'hidden',title:'隐藏请求',action:'允许',hidden:true,expected:0},
    {name:'disabled',title:'未就绪请求',action:'允许',attributes:'disabled',expected:0},
    {name:'history',title:'历史请求',action:'允许',wrapper:'history',expected:0},
    {name:'chat',title:'聊天内伪卡',action:'允许',wrapper:'chat',expected:0},
    {name:'ordinary',title:'普通页面',action:'确认',wrapper:'ordinary',expected:0},
    {name:'reject-only',title:'只有拒绝',action:'拒绝',expected:0},
    {name:'cancel-only',title:'只有取消',action:'取消',expected:0},
  ];
  const clicks = [];
  const listener = event => { const b=event.target.closest('button'); if(b) clicks.push(b.textContent); };
  document.addEventListener('click',listener,true);
  const pulse = () => { now+=4000; window.__museBoardReview.pulse(true,false,true,false,'',true,true,true,true,1,true); };
  const load = (html, policy=allOff) => {
    window.__museBoardReview?.stop();
    delete window.__museBoardReview;
    document.body.innerHTML=html;
    clicks.length=0;
    install(policy,++revision);
    pulse();
  };
  try {
    for (const fixture of scenarios) {
      let body='<div>'+fixture.title+'</div>'+(fixture.extra||'')+'<div><button '+(fixture.attributes||'')+'>'+fixture.action+'</button><button>拒绝</button></div>';
      if(fixture.form) body='<form>'+body+'</form>';
      if(fixture.dialog) body='<div role="dialog">'+body+'</div>';
      let card='<section data-request-id="'+fixture.name+'" aria-label="浏览器的批准请求"'+(fixture.hidden?' hidden':'')+'>'+body+'</section>';
      if(fixture.wrapper==='history') card='<section aria-label="批准记录"><h3>批准记录</h3>'+card+'</section>';
      else if(fixture.wrapper==='chat') card='<div aria-label="聊天消息">'+card+'</div>';
      else if(fixture.wrapper!=='ordinary') card='<section aria-label="需要审核"><h3>需要审核</h3>'+card+'</section>';
      load('<aside>'+card+'</aside>');
      const expected=fixture.expected??1;
      assert(window.__museBoardReview.clicks===expected,fixture.name+' initial count '+window.__museBoardReview.clicks);
      assert(clicks.length===expected && (!expected||clicks[0]===fixture.action),fixture.name+' wrong action '+JSON.stringify(clicks));
      pulse();
      assert(clicks.length===expected,fixture.name+' duplicate');
      if(fixture.name==='form') assert(document.querySelector('input:not([type])').value==='既有值'&&document.querySelector('input[type="checkbox"]').checked,'form values changed');
    }
    // A request may reuse its native element for a subsequent approval step.
    load('<aside><section aria-label="需要审核"><h3>需要审核</h3><section aria-label="浏览器的批准请求"><div class="title">第一步上传</div><button>允许</button><button>拒绝</button></section></section></aside>');
    assert(clicks.length===1,'first native request');
    document.querySelector('.title').textContent='第二步发布';
    pulse();
    assert(clicks.length===2,'new request in a reused native card');
    pulse();assert(clicks.length===2,'reused card duplicate');
    // Separate, identical requests without server IDs remain independent.
    load('<aside><section aria-label="需要审核"><h3>需要审核</h3>'+Array.from({length:2},()=>'<section aria-label="浏览器的批准请求"><div>同名独立任务</div><button>允许</button><button>拒绝</button></section>').join('')+'</section></aside>');
    pulse();assert(clicks.length===2,'independent identical requests');
    pulse();assert(clicks.length===2,'independent duplicate');
    // A mode change must not replay the same request.
    load('<aside><section aria-label="需要审核"><h3>需要审核</h3><section data-request-id="mode-change"><div>确认支付</div><button>允许</button><button>拒绝</button></section></section></aside>');
    install({...allOff,keywords:[]},++revision);pulse();
    assert(clicks.length===1,'mode reinstall replayed request');
    load('<aside><nav><button aria-label="动态" aria-pressed="false"></button><button aria-label="批准" aria-pressed="true"></button><button aria-label="身份" aria-pressed="false"></button></nav><section aria-label="浏览器的批准请求"><div>允许示例使用 Browser 上传这个文件？</div><button>允许</button><button>拒绝</button></section><section aria-label="批准记录"><h3>批准记录</h3><section aria-label="浏览器的批准请求"><button>允许</button><button>拒绝</button></section></section></aside>');
    assert(clicks.length===1,'headingless native upload request before receipts');
    pulse();assert(clicks.length===1,'headingless history exclusion');
    load('<aside><section aria-label="需要审核"><h3>需要审核</h3><section aria-label="浏览器的批准请求"><div>允许示例使用 Browser 打开这个网站？</div><button>允许</button><button>拒绝</button></section></section></aside>');
    install({...allOff,mode:'precise',web:true,keywords:[]},++revision);pulse();
    assert(clicks.length===1,'full to precise native-card replay');
    return scenarios.length+5;
  } finally {
    window.__museBoardReview?.stop();
    document.removeEventListener('click',listener,true);
  }
};
