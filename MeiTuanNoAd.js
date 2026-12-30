// 美团小程序净化 v1.0.1（微信小程序合集净化，来自 ZenmoFeiShi/Qx，鲸落托管）
// v1.0.1: body 为空/非 JSON 时原样放行，不再 $done({body: undefined})
let body = (typeof $response !== 'undefined' && $response) ? $response.body : '';

try {
    if (typeof body === 'string' && body) {
        let obj = JSON.parse(body);

        if (obj?.data) {
            if (Array.isArray(obj.data)) {
                obj.data = obj.data.filter(item => {
                    if (item && item.name) {
                        return ["首页", "神券", "我的"].includes(item.name);
                    }
                    return false;
                });
            } else {
                if (obj.data.oneCentBuy) {
                    delete obj.data.oneCentBuy;
                }
            }
        }

        body = JSON.stringify(obj);
    }
} catch (e) {
    console.log("处理响应出错: " + (e && e.message ? e.message : e));
}

$done(typeof body === 'string' && body ? { body } : {});
