# Siri Mapcar

Ứng dụng Android cảnh báo giới hạn tốc độ và dẫn đường cho tài xế Việt Nam.

## Tính năng

- Màn hình lái xe 2D/3D, sáng/tối, bản đồ xoay theo hướng chạy.
- Biển giới hạn tốc độ: lấy `maxspeed` từ OpenStreetMap; nếu không có thì ước tính theo loại đường và loại xe
  (Thông tư 38/2024/TT-BGTVT), hiển thị kèm dấu `~`. Chạm vào biển để sửa, app ghi nhớ theo đoạn đường.
- Cảnh báo quá tốc độ bằng giọng nói tiếng Việt, tiếng bíp và rung; có ngưỡng cho phép vượt.
- Đọc giới hạn mới khi đổi đoạn đường; cảnh báo camera, trạm thu phí, đường sắt cắt ngang phía trước.
- Chạy nền: vẫn cảnh báo khi tắt màn hình hoặc mở ứng dụng khác (thông báo thường trực, có nút Dừng).
- Tìm địa điểm (gõ không dấu, giọng nói), tìm nhanh xăng dầu, trạm sạc, sân bay, bến xe, ga tàu.
- Dẫn đường từng ngã rẽ có giọng đọc, tự tính lại khi đi lệch.
- Báo cáo biển tốc độ, camera, ùn tắc, biển cấm theo giờ (lưu trên máy).
- Đồng hồ tốc độ lớn + HUD kính lái, thống kê chuyến đi, nhắc nghỉ sau 4 giờ lái.
- Chế độ mô phỏng lái xe tại TP.HCM để thử khi không ra đường.

## Cấu trúc

- `app/src/main/java/.../MainActivity.java`: WebView, GPS, giọng đọc, bíp, rung.
- `app/src/main/java/.../TrackingService.java`: dịch vụ chạy nền.
- `app/src/main/assets/www/`: giao diện (`index.html`, `style.css`, `app.js`), `geo.js`, `limits.js`.

## Build

```
echo "sdk.dir=$ANDROID_HOME" > local.properties
./gradlew assembleDebug   # app/build/outputs/apk/debug/app-debug.apk
```

## Dữ liệu

Bản đồ OpenFreeMap, dữ liệu đường © OpenStreetMap (Overpass), tìm kiếm Nominatim, dẫn đường OSRM.
App cần mạng; không phải thiết bị đo tốc độ được kiểm định và không thay thế biển báo thật.
