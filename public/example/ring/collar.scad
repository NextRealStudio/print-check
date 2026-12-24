// Standalone calibration coupon, dimensions in millimeters.
$fn = 96;
union(){
  translate([-5, -5, 0]) cube([10, 10, 1.2]);
  difference(){
    translate([0,0,1.15]) cylinder(h=1.65,r=2.5);
    translate([0,0,1.1]) cylinder(h=2,r=2.2);
  }
}
